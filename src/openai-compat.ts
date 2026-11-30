/**
 * Análisis con cualquier API compatible con OpenAI (OpenAI, Mistral, Groq, OpenRouter…).
 * El documento se envía como texto (con OCR si es escaneado) al servicio externo; el coste
 * lo paga quien pone la clave de API.
 */
import { z } from "zod";
import { AnalysisSchema, SYSTEM, type ExtractionResult, type Extractor } from "./extraction.js";
import { extractPdfText } from "./pdf-text.js";

type ReadText = (pdf: Buffer) => Promise<{ text: string; source: "pdf" | "ocr" }>;

export class OpenAICompatExtractor implements Extractor {
  private readonly schema = z.toJSONSchema(AnalysisSchema);

  constructor(
    private readonly baseUrl: string,
    private readonly model: string,
    private readonly apiKey: string | undefined,
    private readonly readText: ReadText = async (pdf) => ({ text: await extractPdfText(pdf), source: "pdf" }),
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  get info() {
    return { provider: "openai" as const, model: this.model, local: false };
  }

  async extract(pdf: Buffer): Promise<ExtractionResult> {
    const { text, source } = await this.readText(pdf);
    if (!text.trim()) return { status: "needs_review", reason: "invalid_output", detail: "El documento no tiene texto legible" };

    const messages = [
      { role: "system", content: SYSTEM },
      {
        role: "user",
        content: `Analiza este documento siguiendo las reglas.${source === "ocr" ? " El texto viene de un OCR y puede tener pequeños errores; cita tal cual aparece." : ""} Responde solo con el JSON.\n<<<DOCUMENTO\n${text}\nDOCUMENTO>>>`,
      },
    ];
    // Primero con esquema estricto; algunos proveedores solo aceptan «json_object».
    const formats = [
      { type: "json_schema", json_schema: { name: "analisis", schema: this.schema } },
      { type: "json_object" },
    ];

    for (const response_format of formats) {
      let res: Response;
      try {
        res = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(this.apiKey ? { authorization: `Bearer ${this.apiKey}` } : {}),
          },
          body: JSON.stringify({ model: this.model, temperature: 0, messages, response_format }),
          signal: AbortSignal.timeout(5 * 60_000),
        });
      } catch (e) {
        return { status: "needs_review", reason: "api_error", detail: `No se pudo conectar: ${(e as Error).message}` };
      }
      if (res.status === 400 && response_format.type === "json_schema") continue; // probar el formato simple
      if (!res.ok) {
        // Nunca incluimos la clave en el error.
        const body = (await res.text()).slice(0, 200);
        return { status: "needs_review", reason: "api_error", detail: `El servicio respondió ${res.status}: ${body}` };
      }
      const data = (await res.json()) as {
        model?: string;
        choices?: { finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }[];
      };
      const choice = data.choices?.[0];
      if (choice?.message?.refusal) return { status: "needs_review", reason: "refused" };
      if (choice?.finish_reason === "length") return { status: "needs_review", reason: "truncated" };
      try {
        const parsed = AnalysisSchema.safeParse(JSON.parse(choice?.message?.content ?? ""));
        if (parsed.success) return { status: "ok", model: data.model ?? this.model, analysis: parsed.data };
      } catch {
        // JSON inválido
      }
      return { status: "needs_review", reason: "invalid_output" };
    }
    return { status: "needs_review", reason: "invalid_output" };
  }
}
