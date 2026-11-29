/**
 * Texto del documento, con OCR para PDFs escaneados.
 *
 * - Si el PDF tiene capa de texto, se usa tal cual (y NO se hace OCR: así se siguen
 *   detectando textos ocultos, que el OCR no vería).
 * - Si apenas tiene texto, se renderiza cada página como imagen y se pasa por
 *   Tesseract (tesseract.js, local y gratuito: el documento no sale del equipo).
 *   La primera vez descarga el modelo del idioma y lo guarda en caché.
 */
import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { getDocumentProxy, renderPageAsImage } from "unpdf";
import { extractPdfText } from "./pdf-text.js";

export interface DocumentText {
  text: string;
  source: "pdf" | "ocr";
  pages: number;
  /** Confianza media del OCR (0-100); solo si source = "ocr". */
  confidence?: number;
  /** Páginas no procesadas por superar el máximo. */
  skippedPages?: number;
}

export interface OcrConfig {
  enabled: boolean;
  lang: string; // "spa", "spa+eng"...
  maxPages: number;
  scale: number; // 2 ≈ 144 ppp, buen equilibrio calidad/tiempo
  cacheDir: string;
  /** Mínimo de caracteres por página para considerar que el PDF ya tiene texto. */
  minCharsPerPage: number;
}

export function ocrConfig(env: NodeJS.ProcessEnv = process.env): OcrConfig {
  const n = (v: string | undefined, d: number) => (v && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);
  return {
    enabled: env.OCR_ENABLED !== "false",
    lang: env.OCR_LANG ?? "spa",
    maxPages: n(env.OCR_MAX_PAGES, 10),
    scale: n(env.OCR_SCALE, 2),
    cacheDir: env.OCR_CACHE_DIR ?? ".cache/tesseract",
    minCharsPerPage: n(env.OCR_MIN_CHARS_PER_PAGE, 40),
  };
}

/** Reconoce el texto de una imagen PNG. Inyectable para tests. */
export type Recognizer = (png: Uint8Array) => Promise<{ text: string; confidence: number }>;

export function tesseractRecognizer(cfg: OcrConfig): Recognizer & { terminate(): Promise<void> } {
  let worker: Promise<import("tesseract.js").Worker> | undefined;
  const get = () => {
    worker ??= (async () => {
      mkdirSync(cfg.cacheDir, { recursive: true });
      const { createWorker } = await import("tesseract.js");
      return createWorker(cfg.lang, 1, { cachePath: cfg.cacheDir });
    })();
    return worker;
  };
  const recognize = (async (png: Uint8Array) => {
    const w = await get();
    const { data } = await w.recognize(Buffer.from(png));
    return { text: data.text, confidence: data.confidence };
  }) as Recognizer & { terminate(): Promise<void> };
  recognize.terminate = async () => {
    if (worker) await (await worker).terminate();
    worker = undefined;
  };
  return recognize;
}

export class DocumentTextReader {
  // Caché por huella: análisis y verificación de citas leen el mismo PDF; el OCR es caro.
  private cache = new Map<string, Promise<DocumentText>>();

  constructor(
    private readonly cfg: OcrConfig,
    private readonly recognize: Recognizer = tesseractRecognizer(cfg),
  ) {}

  read(pdf: Buffer): Promise<DocumentText> {
    const key = createHash("sha256").update(pdf).digest("hex");
    let p = this.cache.get(key);
    if (!p) {
      p = this.compute(pdf);
      this.cache.set(key, p);
      p.catch(() => this.cache.delete(key));
      if (this.cache.size > 20) this.cache.delete(this.cache.keys().next().value!);
    }
    return p;
  }

  private async compute(pdf: Buffer): Promise<DocumentText> {
    const doc = await getDocumentProxy(new Uint8Array(pdf));
    const pages = doc.numPages;
    const text = await extractPdfText(pdf);
    const meaningful = text.replace(/\s+/g, "").length;
    if (!this.cfg.enabled || meaningful >= this.cfg.minCharsPerPage * pages) {
      return { text, source: "pdf", pages };
    }

    const n = Math.min(pages, this.cfg.maxPages);
    const parts: string[] = [];
    const confidences: number[] = [];
    for (let i = 1; i <= n; i++) {
      const png = await renderPageAsImage(new Uint8Array(pdf), i, {
        canvasImport: () => import("@napi-rs/canvas"),
        scale: this.cfg.scale,
      });
      const r = await this.recognize(png);
      parts.push(r.text.trim());
      confidences.push(r.confidence);
    }
    return {
      text: parts.join("\n\n"),
      source: "ocr",
      pages,
      confidence: Math.round(confidences.reduce((a, b) => a + b, 0) / Math.max(1, confidences.length)),
      ...(pages > n ? { skippedPages: pages - n } : {}),
    };
  }
}
