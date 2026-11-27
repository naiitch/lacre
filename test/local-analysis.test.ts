import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { analyzeDocument } from "../src/analysis.js";
import type { Analysis, Extractor } from "../src/extraction.js";
import { contextSizeFor, OllamaExtractor } from "../src/ollama.js";
import { findUnverifiedQuotes } from "../src/quotes.js";

// PDF real generado por scripts/make-sample-pdf.ts
const contrato = readFileSync("samples/contrato-prueba.pdf");

const base: Analysis = {
  documentType: "contrato",
  title: "t",
  summary: "s",
  parties: [],
  amounts: [],
  dates: [],
  risks: [],
  suspiciousContent: [],
};

describe("findUnverifiedQuotes", () => {
  const text = "2. Precio. El precio total es de 4.800,00 EUR\nmás IVA, pagadero en dos plazos";
  it("acepta citas literales aunque cambien espacios y mayúsculas", () => {
    const a = { ...base, amounts: [{ value: "4.800,00", currency: "EUR", concept: "precio", quote: "4.800,00 eur más   IVA" }] };
    expect(findUnverifiedQuotes(a, text)).toEqual([]);
  });
  it("marca citas inventadas o vacías", () => {
    const a = {
      ...base,
      risks: [
        { severity: "alta" as const, description: "x", quote: "penalización del 200%" },
        { severity: "baja" as const, description: "y", quote: "" },
      ],
    };
    expect(findUnverifiedQuotes(a, text)).toEqual(["penalización del 200%", ""]);
  });
});

describe("analyzeDocument", () => {
  it("añade las citas no verificadas contra el texto del PDF", async () => {
    const analysis: Analysis = {
      ...base,
      risks: [
        { severity: "alta", description: "Penalización", quote: "abonará el 100% del precio" },
        { severity: "media", description: "Inventado", quote: "cláusula de exclusividad mundial" },
      ],
    };
    const extractor: Extractor = { extract: async () => ({ status: "ok", model: "m", analysis }) };
    const r = await analyzeDocument(extractor, contrato);
    expect(r).toMatchObject({ status: "ok", unverifiedQuotes: ["cláusula de exclusividad mundial"] });
  });
});

describe("contextSizeFor", () => {
  it("usa el mínimo para documentos cortos y crece con el texto", () => {
    expect(contextSizeFor("hola")).toBe(4096);
    expect(contextSizeFor("x".repeat(30_000))).toBe(13312);
    expect(contextSizeFor("x".repeat(500_000))).toBe(32768);
  });
});

describe("OllamaExtractor", () => {
  function fakeFetch(replies: Array<{ status?: number; body: unknown } | Error>) {
    const requests: Array<Record<string, unknown>> = [];
    const f = (async (_url: unknown, init?: RequestInit) => {
      requests.push(JSON.parse(String(init?.body)));
      const r = replies.shift();
      if (!r) throw new Error("sin respuestas");
      if (r instanceof Error) throw r;
      return new Response(JSON.stringify(r.body), { status: r.status ?? 200 });
    }) as typeof fetch;
    return { f, requests };
  }

  it("envía el texto del PDF con el esquema y valida la respuesta", async () => {
    const { f, requests } = fakeFetch([{ body: { message: { content: JSON.stringify(base) }, done_reason: "stop" } }]);
    const r = await new OllamaExtractor("m", "http://x", f).extract(contrato);
    expect(r).toEqual({ status: "ok", model: "m", analysis: base });
    const req = requests[0]!;
    expect(req.format).toMatchObject({ type: "object" });
    const user = (req.messages as Array<{ content: string }>)[1]!.content;
    expect(user).toContain("juzgados de Bilbao");
  });

  it("reintenta con JSON inválido y luego pide revisión", async () => {
    const bad = { body: { message: { content: "{no es json" }, done_reason: "stop" } };
    const { f, requests } = fakeFetch([bad, bad]);
    expect((await new OllamaExtractor("m", "http://x", f).extract(contrato)).status).toBe("needs_review");
    expect(requests).toHaveLength(2);
  });

  it("informa si Ollama no está disponible", async () => {
    const { f } = fakeFetch([new Error("ECONNREFUSED")]);
    expect(await new OllamaExtractor("m", "http://x", f).extract(contrato)).toMatchObject({
      status: "needs_review",
      reason: "api_error",
    });
  });
});
