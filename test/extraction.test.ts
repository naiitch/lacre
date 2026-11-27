import Anthropic from "@anthropic-ai/sdk";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ClaudeExtractor, type Analysis, type Extractor } from "../src/extraction.js";
import { KeyStore } from "../src/keystore.js";
import { buildServer } from "../src/server.js";

const sample: Analysis = {
  documentType: "presupuesto",
  title: "Presupuesto web",
  summary: "Presupuesto de desarrollo web.",
  parties: [{ name: "Cliente SL", role: "cliente", quote: "Cliente SL" }],
  amounts: [{ value: "1.200,00", currency: "EUR", concept: "Desarrollo", quote: "1.200,00 €" }],
  dates: [],
  risks: [{ severity: "media", description: "Renovación automática", quote: "se renovará automáticamente" }],
  suspiciousContent: [],
};

/** Cliente falso: devuelve respuestas en orden y registra las peticiones. */
function fakeClient(responses: Array<Record<string, unknown> | Error>) {
  const calls: unknown[] = [];
  const client = {
    beta: {
      messages: {
        parse: async (params: unknown) => {
          calls.push(params);
          const r = responses.shift();
          if (!r) throw new Error("sin más respuestas");
          if (r instanceof Error) throw r;
          return r;
        },
      },
    },
  } as unknown as Anthropic;
  return { client, calls };
}

const pdf = Buffer.from("%PDF-1.7\nhola\n%%EOF");

describe("ClaudeExtractor", () => {
  it("devuelve el análisis validado y envía el PDF como documento", async () => {
    const { client, calls } = fakeClient([{ stop_reason: "end_turn", model: "m", parsed_output: sample }]);
    const r = await new ClaudeExtractor(client, "m").extract(pdf);
    expect(r).toEqual({ status: "ok", model: "m", analysis: sample });
    const params = calls[0] as { messages: { content: { type: string; source?: { data: string } }[] }[] };
    const doc = params.messages[0]!.content[0]!;
    expect(doc.type).toBe("document");
    expect(Buffer.from(doc.source!.data, "base64").equals(pdf)).toBe(true);
  });

  it("reintenta una vez si la salida no valida y luego pide revisión", async () => {
    const bad = { stop_reason: "end_turn", model: "m", parsed_output: null };
    const { client, calls } = fakeClient([bad, bad]);
    expect(await new ClaudeExtractor(client, "m").extract(pdf)).toEqual({
      status: "needs_review",
      reason: "invalid_output",
    });
    expect(calls).toHaveLength(2);
  });

  it("no reintenta ante rechazo o truncado", async () => {
    const { client } = fakeClient([{ stop_reason: "refusal", parsed_output: null }]);
    expect((await new ClaudeExtractor(client, "m").extract(pdf)).status).toBe("needs_review");
    const t = fakeClient([{ stop_reason: "max_tokens", parsed_output: null }]);
    expect(await new ClaudeExtractor(t.client, "m").extract(pdf)).toEqual({ status: "needs_review", reason: "truncated" });
  });

  it("convierte errores de la API en revisión manual", async () => {
    const err = new Anthropic.APIError(529, undefined, "sobrecargado", undefined);
    const { client } = fakeClient([err]);
    expect(await new ClaudeExtractor(client, "m").extract(pdf)).toMatchObject({
      status: "needs_review",
      reason: "api_error",
    });
  });
});

describe("POST /analyze", () => {
  let dir: string;
  let keys: KeyStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "firma-"));
    keys = new KeyStore(dir, "passphrase-de-prueba-larga");
    keys.init();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  async function post(app: ReturnType<typeof buildServer>, data: Buffer) {
    const fd = new FormData();
    fd.append("file", new Blob([new Uint8Array(data)]), "d.pdf");
    const req = new Request("http://local", { method: "POST", body: fd });
    return app.inject({
      method: "POST",
      url: "/analyze",
      payload: Buffer.from(await req.arrayBuffer()),
      headers: { "content-type": req.headers.get("content-type")! },
    });
  }

  it("503 si no hay extractor configurado", async () => {
    const res = await post(buildServer(keys), pdf);
    expect(res.statusCode).toBe(503);
  });

  it("200 con análisis y hash del documento", async () => {
    const extractor: Extractor = { extract: async () => ({ status: "ok", model: "m", analysis: sample }) };
    const res = await post(buildServer(keys, { extractor }), pdf);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ status: "ok", analysis: { title: "Presupuesto web" } });
    expect(res.json().documentHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("422 cuando requiere revisión manual", async () => {
    const extractor: Extractor = { extract: async () => ({ status: "needs_review", reason: "refused" }) };
    const res = await post(buildServer(keys, { extractor }), pdf);
    expect(res.statusCode).toBe(422);
  });
});
