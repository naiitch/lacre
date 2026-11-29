import { ClaudeExtractor, type ExtractionResult, type Extractor } from "./extraction.js";
import type { DocumentTextReader } from "./ocr.js";
import { OllamaExtractor } from "./ollama.js";
import { extractPdfText } from "./pdf-text.js";
import { findUnverifiedQuotes } from "./quotes.js";

export type AnalysisReport = ExtractionResult & {
  unverifiedQuotes?: string[];
  /** De dónde salió el texto con el que se comprobaron las citas. */
  text?: { source: "pdf" | "ocr"; confidence?: number; skippedPages?: number };
};

/** Ejecuta el extractor y comprueba que cada cita exista en el texto real del PDF (o en su OCR). */
export async function analyzeDocument(extractor: Extractor, pdf: Buffer, reader?: DocumentTextReader): Promise<AnalysisReport> {
  const result = await extractor.extract(pdf);
  if (result.status !== "ok") return result;
  let text = "";
  let info: AnalysisReport["text"] = { source: "pdf" };
  try {
    if (reader) {
      const r = await reader.read(pdf); // en caché: si el extractor ya hizo OCR, no se repite
      text = r.text;
      info = { source: r.source, confidence: r.confidence, skippedPages: r.skippedPages };
    } else {
      text = await extractPdfText(pdf);
    }
  } catch {
    // PDF ilegible: todas las citas quedan sin verificar.
  }
  return {
    ...result,
    unverifiedQuotes: findUnverifiedQuotes(result.analysis, text, { tolerant: info.source === "ocr" }),
    text: info,
  };
}

/**
 * EXTRACTOR=ollama (por defecto, gratis y local) | claude (de pago, requiere ANTHROPIC_API_KEY).
 * Con `reader`, Ollama recibe también el texto de los PDF escaneados (OCR). Claude lee
 * los escaneados directamente porque recibe el PDF.
 */
export function createExtractor(env: NodeJS.ProcessEnv = process.env, reader?: DocumentTextReader): Extractor | undefined {
  const kind = env.EXTRACTOR ?? "ollama";
  if (kind === "ollama") {
    return reader ? new OllamaExtractor(undefined, undefined, undefined, undefined, (pdf) => reader.read(pdf)) : new OllamaExtractor();
  }
  if (kind === "claude") return env.ANTHROPIC_API_KEY ? new ClaudeExtractor() : undefined;
  throw new Error(`EXTRACTOR desconocido: ${kind}`);
}
