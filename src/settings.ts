/**
 * Ajustes que el usuario cambia desde la interfaz (no desde .env): motor de IA y su
 * clave de API, y el email propio para las notificaciones.
 *
 * Se guardan en settings.json (fuera de git). Las claves de API nunca se devuelven
 * enteras a la interfaz: solo los últimos 4 caracteres.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { z } from "zod";

export const AiSettingsSchema = z.discriminatedUnion("provider", [
  z.object({ provider: z.literal("ollama"), model: z.string().min(1).max(100) }),
  z.object({ provider: z.literal("anthropic"), model: z.string().min(1).max(100), apiKey: z.string().max(300).optional() }),
  z.object({
    // Cualquier API compatible con OpenAI: OpenAI, Mistral, Groq, OpenRouter…
    provider: z.literal("openai"),
    model: z.string().min(1).max(100),
    baseUrl: z.string().url().max(300),
    apiKey: z.string().max(300).optional(),
  }),
]);
export type AiSettings = z.infer<typeof AiSettingsSchema>;

export const SettingsSchema = z.object({
  ai: AiSettingsSchema,
  myEmail: z.string().email().max(200).or(z.literal("")).default(""),
});
export type Settings = z.infer<typeof SettingsSchema>;

export class SettingsStore {
  private data: Settings;
  private listeners: ((s: Settings) => void)[] = [];

  constructor(
    private readonly path: string,
    defaults: Settings,
  ) {
    let loaded: unknown;
    try {
      loaded = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined;
    } catch {
      loaded = undefined; // archivo dañado: se vuelve a los valores por defecto
    }
    const parsed = SettingsSchema.safeParse(loaded);
    this.data = parsed.success ? parsed.data : defaults;
  }

  get(): Settings {
    return structuredClone(this.data);
  }

  /** Lo que ve la interfaz: sin claves de API. */
  publicView() {
    const ai = this.data.ai;
    const key = "apiKey" in ai && ai.apiKey ? `…${ai.apiKey.slice(-4)}` : null;
    return { ...this.data, ai: { ...ai, apiKey: undefined, apiKeyHint: key } };
  }

  /**
   * Aplica cambios. Si llega la IA sin apiKey pero el proveedor no cambia, se conserva la
   * clave guardada (la interfaz no la conoce y no debe obligar a escribirla otra vez).
   */
  update(patch: unknown): Settings {
    const p = (patch ?? {}) as Partial<Settings> & { ai?: Record<string, unknown> };
    const next: Record<string, unknown> = { ...this.data, ...p };
    if (p.ai) {
      const prev = this.data.ai as Record<string, unknown>;
      const ai = { ...p.ai };
      if (!ai.apiKey && prev.provider === ai.provider && prev.apiKey) ai.apiKey = prev.apiKey;
      next.ai = ai;
    }
    this.data = SettingsSchema.parse(next);
    writeFileSync(this.path, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    for (const fn of this.listeners) fn(this.get());
    return this.get();
  }

  onChange(fn: (s: Settings) => void) {
    this.listeners.push(fn);
  }
}
