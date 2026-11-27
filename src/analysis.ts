import { ClaudeExtractor, type ExtractionResult, type Extractor } from "./extraction.js";
import { OllamaExtractor } from "./ollama.js";
import { extractPdfText } from "./pdf-text.js";
import { findUnverifiedQuotes } from "./quotes.js";

export type AnalysisReport = ExtractionResult & { unverifiedQuotes?: string[] };

/** Ejecuta el extractor y comprueba que cada cita exista en el texto real del PDF. */
export async function analyzeDocument(extractor: Extractor, pdf: Buffer): Promise<AnalysisReport> {
  const result = await extractor.extract(pdf);
  if (result.status !== "ok") return result;
  let text = "";
  try {
    text = await extractPdfText(pdf);
  } catch {
    // PDF que unpdf no puede leer: todas las citas quedan sin verificar.
  }
  return { ...result, unverifiedQuotes: findUnverifiedQuotes(result.analysis, text) };
}

/**
 * EXTRACTOR=ollama (por defecto, gratis y local) | claude (de pago, requiere ANTHROPIC_API_KEY).
 */
export function createExtractor(env: NodeJS.ProcessEnv = process.env): Extractor | undefined {
  const kind = env.EXTRACTOR ?? "ollama";
  if (kind === "ollama") return new OllamaExtractor();
  if (kind === "claude") return env.ANTHROPIC_API_KEY ? new ClaudeExtractor() : undefined;
  throw new Error(`EXTRACTOR desconocido: ${kind}`);
}
