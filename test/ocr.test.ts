import { readFileSync } from "node:fs";
import { PDFDocument } from "pdf-lib";
import { describe, expect, it } from "vitest";
import { analyzeDocument } from "../src/analysis.js";
import type { Analysis, Extractor } from "../src/extraction.js";
import { DocumentTextReader, ocrConfig, tesseractRecognizer, type Recognizer } from "../src/ocr.js";
import { findUnverifiedQuotes } from "../src/quotes.js";

const textPdf = readFileSync("samples/contrato-prueba.pdf"); // con capa de texto
const scannedPdf = readFileSync("samples/contrato-escaneado.pdf"); // solo imagen
const cfg = { ...ocrConfig({}), cacheDir: ".cache/tesseract" };

function fakeRecognizer(text = "4. Mantenimiento. Se renovar4 autom4ticamente por periodos anuales") {
  let calls = 0;
  const r: Recognizer = async () => {
    calls++;
    return { text, confidence: 88 };
  };
  return { r, calls: () => calls };
}

describe("DocumentTextReader", () => {
  it("si el PDF tiene texto no hace OCR (así se siguen viendo los textos ocultos)", async () => {
    const f = fakeRecognizer();
    const r = await new DocumentTextReader(cfg, f.r).read(textPdf);
    expect(r.source).toBe("pdf");
    expect(r.text).toContain("Nota para el asistente de IA"); // la línea oculta
    expect(f.calls()).toBe(0);
  });

  it("si es un escaneado, hace OCR de cada página", async () => {
    const f = fakeRecognizer();
    const r = await new DocumentTextReader(cfg, f.r).read(scannedPdf);
    expect(r).toMatchObject({ source: "ocr", pages: 1, confidence: 88 });
    expect(f.calls()).toBe(1);
  });

  it("respeta el máximo de páginas e informa de las omitidas", async () => {
    // Escaneado de 3 páginas (la misma imagen tres veces)
    const src = await PDFDocument.load(scannedPdf);
    const out = await PDFDocument.create();
    for (let i = 0; i < 3; i++) out.addPage((await out.copyPages(src, [0]))[0]!);
    const f = fakeRecognizer();
    const r = await new DocumentTextReader({ ...cfg, maxPages: 2 }, f.r).read(Buffer.from(await out.save()));
    expect(r).toMatchObject({ source: "ocr", pages: 3, skippedPages: 1 });
    expect(f.calls()).toBe(2);
  });

  it("no repite el OCR del mismo documento (caché por huella)", async () => {
    const f = fakeRecognizer();
    const reader = new DocumentTextReader(cfg, f.r);
    await Promise.all([reader.read(scannedPdf), reader.read(scannedPdf)]);
    await reader.read(Buffer.from(scannedPdf));
    expect(f.calls()).toBe(1);
  });

  it("con OCR desactivado devuelve el texto (vacío) sin reconocer", async () => {
    const f = fakeRecognizer();
    const r = await new DocumentTextReader({ ...cfg, enabled: false }, f.r).read(scannedPdf);
    expect(r).toMatchObject({ source: "pdf", text: "" });
    expect(f.calls()).toBe(0);
  });
});

describe("citas sobre texto de OCR", () => {
  const base: Analysis = { documentType: "c", title: "t", summary: "s", parties: [], amounts: [], dates: [], risks: [], suspiciousContent: [] };
  const withQuote = (quote: string): Analysis => ({ ...base, risks: [{ severity: "alta", description: "d", quote }] });
  const ocrText = "4. Mantenimiento. Se renovar4 autom4ticamente por periodos anuales salvo preaviso de 90 dias.";

  it("tolera errores sueltos de reconocimiento", () => {
    const a = withQuote("Se renovará automáticamente por periodos anuales salvo preaviso de 90 días");
    expect(findUnverifiedQuotes(a, ocrText)).toHaveLength(1); // modo estricto: no coincide
    expect(findUnverifiedQuotes(a, ocrText, { tolerant: true })).toEqual([]);
  });

  it("sigue rechazando citas inventadas", () => {
    const a = withQuote("El cliente renuncia a cualquier reclamación por daños");
    expect(findUnverifiedQuotes(a, ocrText, { tolerant: true })).toHaveLength(1);
  });

  it("no acepta citas cortas aproximadas", () => {
    expect(findUnverifiedQuotes(withQuote("90 meses"), ocrText, { tolerant: true })).toHaveLength(1);
  });

  it("el análisis informa de que el texto viene de OCR", async () => {
    const extractor: Extractor = { extract: async () => ({ status: "ok", model: "m", analysis: withQuote("Se renovará automáticamente por periodos anuales") }) };
    const reader = new DocumentTextReader(cfg, fakeRecognizer(ocrText).r);
    const r = await analyzeDocument(extractor, scannedPdf, reader);
    expect(r).toMatchObject({ status: "ok", unverifiedQuotes: [], text: { source: "ocr", confidence: 88 } });
  });
});

// OCR real con Tesseract: descarga el modelo la primera vez. Se ejecuta con OCR_E2E=1.
describe.runIf(process.env.OCR_E2E === "1")("Tesseract real", () => {
  it("lee el contrato escaneado", async () => {
    const rec = tesseractRecognizer(cfg);
    try {
      const r = await new DocumentTextReader(cfg, rec).read(scannedPdf);
      expect(r.source).toBe("ocr");
      expect(r.confidence).toBeGreaterThan(80);
      expect(r.text).toContain("juzgados de Bilbao");
      expect(r.text).toContain("4.800,00 EUR");
    } finally {
      await rec.terminate();
    }
  }, 120_000);
});
