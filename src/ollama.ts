import { z } from "zod";
import { AnalysisSchema, SYSTEM, type ExtractionResult, type Extractor } from "./extraction.js";
import { extractPdfText } from "./pdf-text.js";

/** Tope de tokens generados: el análisis cabe de sobra y evita respuestas desbocadas. */
export const MAX_OUTPUT_TOKENS = 2048;
const PROMPT_OVERHEAD_TOKENS = 1024; // instrucciones + esquema

/**
 * Contexto justo para este documento (múltiplo de 1024, entre 2048 y 32768).
 * Un contexto mayor del necesario gasta RAM y tiempo; así se adapta solo al PDF
 * y a cualquier máquina, sin configurarlo.
 */
export function contextSizeFor(text: string): number {
  const docTokens = Math.ceil(text.length / 3); // estimación conservadora para español
  const needed = docTokens + PROMPT_OVERHEAD_TOKENS + MAX_OUTPUT_TOKENS;
  return Math.min(32768, Math.max(2048, Math.ceil(needed / 1024) * 1024));
}

/**
 * Extractor local y gratuito con Ollama. Los datos no salen del equipo.
 * Los modelos locales no leen PDF: se les pasa el texto extraído.
 * Ollama restringe la salida al JSON Schema (`format`), y además validamos con Zod.
 */
export class OllamaExtractor implements Extractor {
  private readonly schema = z.toJSONSchema(AnalysisSchema);

  constructor(
    private readonly model: string = process.env.OLLAMA_MODEL ?? "qwen3.5:4b",
    private readonly baseUrl: string = process.env.OLLAMA_URL ?? "http://127.0.0.1:11434",
    private readonly fetchImpl: typeof fetch = fetch,
    // CPU sin GPU puede tardar muchos minutos; en un equipo potente se puede bajar.
    private readonly timeoutMs = Number(process.env.OLLAMA_TIMEOUT_MIN ?? 20) * 60_000,
    // Lector de texto: con OCR para escaneados (ver ocr.ts); por defecto, solo la capa de texto.
    private readonly readText: (pdf: Buffer) => Promise<{ text: string; source: "pdf" | "ocr" }> = async (pdf) => ({
      text: await extractPdfText(pdf),
      source: "pdf",
    }),
  ) {}

  get info() {
    return { provider: "ollama" as const, model: this.model, local: true };
  }

  async extract(pdf: Buffer): Promise<ExtractionResult> {
    const { text, source } = await this.readText(pdf);
    if (!text.trim()) {
      return {
        status: "needs_review",
        reason: "invalid_output",
        detail: source === "ocr" ? "El OCR no ha reconocido texto en el documento" : "El PDF no tiene texto (¿escaneado?)",
      };
    }
    if (contextSizeFor(text) === 32768 && text.length / 3 > 32768 - PROMPT_OVERHEAD_TOKENS - MAX_OUTPUT_TOKENS) {
      // No truncamos en silencio: un análisis de medio contrato es peor que ninguno.
      return { status: "needs_review", reason: "invalid_output", detail: "Documento demasiado largo para el modelo local" };
    }

    for (let attempt = 0; attempt < 2; attempt++) {
      let body: { message?: { content?: string }; done_reason?: string };
      try {
        const res = await this.fetchImpl(`${this.baseUrl}/api/chat`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          signal: AbortSignal.timeout(this.timeoutMs),
          body: JSON.stringify({
            model: this.model,
            // Streaming: sin él, Node corta a los 300 s esperando cabeceras en CPUs lentas.
            stream: true,
            think: false,
            format: this.schema,
            keep_alive: "10m", // evita recargar el modelo entre documentos seguidos
            options: { temperature: 0, num_ctx: contextSizeFor(text), num_predict: MAX_OUTPUT_TOKENS },
            messages: [
              { role: "system", content: SYSTEM },
              {
                role: "user",
                content: `Analiza este documento siguiendo las reglas.${source === "ocr" ? " El texto viene de un OCR de un documento escaneado: puede tener pequeños errores de reconocimiento; cita tal cual aparece." : ""} Texto del documento entre las marcas:\n<<<DOCUMENTO\n${text}\nDOCUMENTO>>>`,
              },
            ],
          }),
        });
        if (!res.ok) {
          return { status: "needs_review", reason: "api_error", detail: `Ollama ${res.status}: ${await res.text()}` };
        }
        // NDJSON: una línea por fragmento; la última trae done_reason.
        let content = "";
        let doneReason: string | undefined;
        for (const line of (await res.text()).split("\n")) {
          if (!line.trim()) continue;
          const chunk = JSON.parse(line) as { message?: { content?: string }; done_reason?: string; error?: string };
          if (chunk.error) return { status: "needs_review", reason: "api_error", detail: `Ollama: ${chunk.error}` };
          content += chunk.message?.content ?? "";
          doneReason = chunk.done_reason ?? doneReason;
        }
        body = { message: { content }, done_reason: doneReason };
      } catch (err) {
        return { status: "needs_review", reason: "api_error", detail: `Ollama no disponible: ${(err as Error).message}` };
      }

      if (body.done_reason === "length") return { status: "needs_review", reason: "truncated" };
      try {
        const parsed = AnalysisSchema.safeParse(JSON.parse(body.message?.content ?? ""));
        if (parsed.success) return { status: "ok", model: this.model, analysis: parsed.data };
      } catch {
        // JSON inválido: reintento
      }
    }
    return { status: "needs_review", reason: "invalid_output" };
  }
}
