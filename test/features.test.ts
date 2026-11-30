import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { compareTexts } from "../src/compare.js";
import { EnvelopeStore } from "../src/envelopes.js";
import type { Analysis, Extractor } from "../src/extraction.js";
import { KeyStore } from "../src/keystore.js";
import { NotificationStore, parseDocumentDate } from "../src/notifications.js";
import { OpenAICompatExtractor } from "../src/openai-compat.js";
import { extractPdfText } from "../src/pdf-text.js";
import { ReceiptStore } from "../src/receipts.js";
import { buildServer } from "../src/server.js";
import { SettingsStore } from "../src/settings.js";
import { TemplateStore, textToPdf } from "../src/templates.js";

let dir: string;
let keys: KeyStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "feat-"));
  keys = new KeyStore(join(dir, "keys"), "passphrase-de-prueba-larga");
  keys.init();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const pdf = Buffer.from("%PDF-1.7\ncontrato\n%%EOF");
async function form(files: [string, Buffer][], fields: Record<string, string> = {}) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  for (const [name, data] of files) fd.append("file", new Blob([new Uint8Array(data)]), name);
  const req = new Request("http://x", { method: "POST", body: fd });
  return { payload: Buffer.from(await req.arrayBuffer()), headers: { "content-type": req.headers.get("content-type")! } };
}

describe("ajustes", () => {
  const defaults = { ai: { provider: "ollama" as const, model: "qwen3.5:4b" }, myEmail: "" };

  it("nunca devuelve la clave de API y la conserva si no se vuelve a escribir", () => {
    const s = new SettingsStore(join(dir, "settings.json"), defaults);
    s.update({ ai: { provider: "openai", model: "gpt-x", baseUrl: "https://api.example.com/v1", apiKey: "sk-secreta-1234" } }); // gitleaks:allow (clave falsa de test)
    const view = JSON.stringify(s.publicView());
    expect(view).not.toContain("sk-secreta");
    expect(s.publicView().ai).toMatchObject({ apiKeyHint: "…1234" });
    // Cambiar solo el modelo no borra la clave.
    s.update({ ai: { provider: "openai", model: "gpt-y", baseUrl: "https://api.example.com/v1" } });
    expect(s.get().ai).toMatchObject({ model: "gpt-y", apiKey: "sk-secreta-1234" }); // gitleaks:allow (clave falsa de test)
    // Persiste en disco y se recarga.
    expect(new SettingsStore(join(dir, "settings.json"), defaults).get().ai).toMatchObject({ model: "gpt-y" });
  });

  it("rechaza ajustes no válidos y no los guarda", () => {
    const s = new SettingsStore(join(dir, "settings.json"), defaults);
    expect(() => s.update({ ai: { provider: "openai", model: "x", baseUrl: "no-es-url" } })).toThrow();
    expect(() => s.update({ myEmail: "no-es-email" })).toThrow();
    expect(s.get()).toEqual(defaults);
  });

  it("cambiar el motor en Ajustes cambia el análisis sin reiniciar", async () => {
    const settings = new SettingsStore(join(dir, "settings.json"), defaults);
    const app = buildServer(keys, { settings });
    expect((await app.inject({ method: "GET", url: "/status" })).json().ai).toMatchObject({ provider: "ollama", model: "qwen3.5:4b" });
    const put = await app.inject({ method: "PUT", url: "/settings", payload: { ai: { provider: "anthropic", model: "claude-opus-5-5", apiKey: "sk-ant-x" } } });
    expect(put.statusCode).toBe(200);
    expect(put.body).not.toContain("sk-ant-x");
    expect((await app.inject({ method: "GET", url: "/status" })).json().ai).toMatchObject({ provider: "claude", local: false });
  });
});

describe("IA compatible con OpenAI", () => {
  const analysis: Analysis = { documentType: "c", title: "t", summary: "s", parties: [], amounts: [], dates: [], risks: [], suspiciousContent: [] };
  const readText = async () => ({ text: "texto del contrato", source: "pdf" as const });

  function fakeApi(responses: { status: number; body: unknown }[]) {
    const calls: { url: string; auth: string | null; body: Record<string, unknown> }[] = [];
    const f = (async (url: string, init?: RequestInit) => {
      calls.push({ url, auth: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
      const r = responses.shift()!;
      return new Response(JSON.stringify(r.body), { status: r.status });
    }) as unknown as typeof fetch;
    return { f, calls };
  }

  it("envía el texto con la clave y valida el JSON", async () => {
    const api = fakeApi([{ status: 200, body: { model: "gpt-x", choices: [{ finish_reason: "stop", message: { content: JSON.stringify(analysis) } }] } }]);
    const r = await new OpenAICompatExtractor("https://api.example.com/v1/", "gpt-x", "sk-1", readText, api.f).extract(pdf);
    expect(r).toEqual({ status: "ok", model: "gpt-x", analysis });
    expect(api.calls[0]).toMatchObject({ url: "https://api.example.com/v1/chat/completions", auth: "Bearer sk-1" });
    expect(api.calls[0]!.body.response_format).toMatchObject({ type: "json_schema" });
  });

  it("si el proveedor no acepta esquemas, reintenta con json_object", async () => {
    const api = fakeApi([
      { status: 400, body: { error: "response_format no soportado" } },
      { status: 200, body: { choices: [{ message: { content: JSON.stringify(analysis) } }] } },
    ]);
    const r = await new OpenAICompatExtractor("https://x/v1", "m", "k", readText, api.f).extract(pdf);
    expect(r.status).toBe("ok");
    expect(api.calls[1]!.body.response_format).toEqual({ type: "json_object" });
  });

  it("los errores no incluyen la clave", async () => {
    const api = fakeApi([{ status: 401, body: { error: "clave no válida" } }]);
    const r = await new OpenAICompatExtractor("https://x/v1", "m", "sk-muy-secreta", readText, api.f).extract(pdf);
    expect(r).toMatchObject({ status: "needs_review", reason: "api_error" });
    expect(JSON.stringify(r)).not.toContain("sk-muy-secreta");
  });

  it("rechazo y respuesta cortada piden revisión manual", async () => {
    const refused = fakeApi([{ status: 200, body: { choices: [{ message: { content: null, refusal: "no" } }] } }]);
    expect((await new OpenAICompatExtractor("https://x", "m", "k", readText, refused.f).extract(pdf)).status).toBe("needs_review");
    const cut = fakeApi([{ status: 200, body: { choices: [{ finish_reason: "length", message: { content: "{" } }] } }]);
    expect(await new OpenAICompatExtractor("https://x", "m", "k", readText, cut.f).extract(pdf)).toMatchObject({ reason: "truncated" });
  });
});

describe("recibos y QR", () => {
  it("guarda cada recibo, lo devuelve y genera su QR", async () => {
    const receipts = new ReceiptStore(join(dir, "receipts"));
    const app = buildServer(keys, { receipts, appUrl: "https://lacre.example.org" });
    const signed = (await app.inject({ method: "POST", url: "/sign", ...(await form([["c.pdf", pdf]])) })).json();
    const list = (await app.inject({ method: "GET", url: "/receipts" })).json().receipts;
    expect(list).toEqual([expect.objectContaining({ id: signed.documentHash, fileName: "c.pdf", type: "single" })]);
    expect((await app.inject({ method: "GET", url: `/receipts/${signed.documentHash}` })).json()).toEqual(signed);
    const qr = await app.inject({ method: "GET", url: `/receipts/${signed.documentHash}/qr.svg` });
    expect(qr.headers["content-type"]).toBe("image/svg+xml");
    expect(qr.body).toMatch(/^<svg/);
  });

  it("no acepta identificadores con rutas ni inexistentes", async () => {
    const app = buildServer(keys, { receipts: new ReceiptStore(join(dir, "receipts")) });
    for (const id of ["..%2F..%2Fkeys", "a".repeat(64), "env-xx"]) {
      expect((await app.inject({ method: "GET", url: `/receipts/${id}` })).statusCode).toBe(404);
    }
  });
});

describe("notificaciones", () => {
  it("interpreta las fechas que devuelve el análisis", () => {
    expect(parseDocumentDate("2027-01-15")).toBe("2027-01-15");
    expect(parseDocumentDate("15/01/2027")).toBe("2027-01-15");
    expect(parseDocumentDate("3 de noviembre de 2026")).toBe("2026-11-03");
    expect(parseDocumentDate("31/02/2027")).toBeUndefined();
    expect(parseDocumentDate("dentro de un mes")).toBeUndefined();
  });

  it("no duplica recordatorios y lleva la cuenta de no leídas", () => {
    const n = new NotificationStore(join(dir, "n.json"), () => new Date("2026-11-30T10:00:00Z"));
    n.add({ type: "reminder", title: "Fin del plazo", body: "a", dueAt: "2027-01-15", key: "k1" });
    n.add({ type: "reminder", title: "Fin del plazo", body: "a", dueAt: "2027-01-15", key: "k1" });
    n.add({ type: "envelope_signed", title: "Ana ha firmado", body: "b" });
    expect(n.list()).toHaveLength(2);
    expect(n.unread()).toBe(2);
    n.markRead([n.list()[0]!.id]);
    expect(n.unread()).toBe(1);
    expect(new NotificationStore(join(dir, "n.json")).list()).toHaveLength(2); // persiste
  });

  it("el análisis crea recordatorios solo de fechas futuras", async () => {
    const notifications = new NotificationStore(join(dir, "n.json"));
    const analysis: Analysis = {
      documentType: "c", title: "t", summary: "s", parties: [], amounts: [], risks: [], suspiciousContent: [],
      dates: [
        { date: "2099-01-15", meaning: "Fin del preaviso", quote: "q" },
        { date: "2001-01-01", meaning: "Fecha pasada", quote: "q" },
        { date: "sin fecha", meaning: "Ilegible", quote: "q" },
      ],
    };
    const extractor: Extractor = { extract: async () => ({ status: "ok", model: "m", analysis }) };
    const app = buildServer(keys, { extractor, notifications });
    await app.inject({ method: "POST", url: "/analyze", ...(await form([["contrato.pdf", pdf]])) });
    expect(notifications.list()).toEqual([expect.objectContaining({ type: "reminder", title: "Fin del preaviso", dueAt: "2099-01-15", body: "«contrato.pdf»" })]);
  });

  it("avisa cuando un sobre me incluye, cuando alguien firma y cuando se completa", async () => {
    const settings = new SettingsStore(join(dir, "s.json"), { ai: { provider: "ollama", model: "m" }, myEmail: "yo@example.com" });
    const notifications = new NotificationStore(join(dir, "n.json"));
    const receipts = new ReceiptStore(join(dir, "receipts"));
    const app = buildServer(keys, { settings, notifications, receipts, envelopes: new EnvelopeStore(join(dir, "env"), keys) });
    const signers = [{ name: "Yo Mismo", email: "yo@example.com" }];
    const created = (await app.inject({ method: "POST", url: "/envelopes", ...(await form([["c.pdf", pdf]], { signers: JSON.stringify(signers) })) })).json();
    expect(notifications.list()[0]).toMatchObject({ type: "envelope_received", link: `#firmar=${created.signers[0].token}` });
    await app.inject({ method: "POST", url: `/envelopes/sign/${created.signers[0].token}`, payload: { typedName: "Yo Mismo", consent: true } });
    const types = notifications.list().map((n) => n.type);
    expect(types).toEqual(["envelope_completed", "envelope_signed", "envelope_received"]);
    expect(notifications.list()[0]!.link).toBe(`#verificar=env-${created.envelopeId}`);
    expect(receipts.get(`env-${created.envelopeId}`)).toMatchObject({ type: "envelope" });
  });
});

describe("comparar versiones", () => {
  it("cuenta y marca lo añadido y lo quitado", () => {
    const r = compareTexts("El precio es de 800 euros al mes.", "El precio es de 1200 euros al mes, con permanencia.");
    expect(r).toMatchObject({ sameText: false, added: 3, removed: 1 });
    expect(r.parts.filter((p) => p.change === "removed").map((p) => p.text.trim())).toEqual(["800"]);
  });

  it("no marca como cambio un salto de línea distinto", () => {
    const r = compareTexts("Renta de 800 euros\nal mes.", "Renta de 1200 euros al\nmes.");
    expect(r.parts.filter((p) => p.change !== "same").map((p) => p.text)).toEqual(["800", "1200"]);
  });

  it("detecta el mismo texto aunque cambien los espacios", () => {
    expect(compareTexts("Hola   mundo\n\nfin", "Hola mundo\nfin").sameText).toBe(true);
  });

  it("compara dos PDF reales por la API", async () => {
    const a = await textToPdf("# Contrato\n\nRenta de 800 euros.");
    const b = await textToPdf("# Contrato\n\nRenta de 900 euros.");
    const app = buildServer(keys);
    const res = await app.inject({ method: "POST", url: "/compare", ...(await form([["a.pdf", a], ["b.pdf", b]])) });
    expect(res.json()).toMatchObject({ identical: false, sameText: false, added: 1, removed: 1 });
    const same = await app.inject({ method: "POST", url: "/compare", ...(await form([["a.pdf", a], ["a2.pdf", a]])) });
    expect(same.json()).toMatchObject({ identical: true, sameText: true });
  });
});

describe("plantillas", () => {
  const store = () => new TemplateStore("templates/base", join(dir, "user"));

  it("incluye las plantillas base con sus huecos", () => {
    const list = store().list();
    expect(list.map((t) => t.id)).toEqual(expect.arrayContaining(["base:alquiler-vivienda", "base:prestamo-particulares", "base:compraventa", "base:confidencialidad"]));
    expect(list.find((t) => t.id === "base:alquiler-vivienda")!.fields).toContain("Renta mensual en euros");
  });

  it("genera un PDF con los huecos rellenos (tildes y € incluidos)", async () => {
    const s = store();
    const { info } = s.get("base:prestamo-particulares");
    const values = Object.fromEntries(info.fields.map((f) => [f, `Valor de ${f} — ñ € «»`]));
    const { pdf: out, title } = await s.render("base:prestamo-particulares", values);
    expect(title).toBe("Contrato de préstamo entre particulares");
    const text = (await extractPdfText(out)).replace(/\s+/g, " "); // el texto se parte en líneas al ajustar
    expect(text).toContain("Valor de Importe en euros - ñ € «»");
    expect(text).not.toContain("{{");
  });

  it("exige todos los campos", async () => {
    await expect(store().render("base:compraventa", {})).rejects.toMatchObject({ statusCode: 400 });
  });

  it("sube, usa y borra plantillas propias; las base no se borran", async () => {
    const app = buildServer(keys, { templates: store() });
    writeFileSync(join(dir, "mia.md"), "# Mi recibí\n\nRecibí de {{Nombre}} la cantidad de {{Importe}}.");
    const up = await app.inject({ method: "POST", url: "/templates", ...(await form([["mia.md", readFileSync(join(dir, "mia.md"))]])) });
    expect(up.statusCode).toBe(201);
    const id = up.json().id;
    expect(up.json()).toMatchObject({ title: "Mi recibí", own: true, fields: ["Nombre", "Importe"] });
    const pdfRes = await app.inject({ method: "POST", url: `/templates/${id}/render`, payload: { values: { Nombre: "Ana", Importe: "50 €" } } });
    expect(pdfRes.headers["content-type"]).toBe("application/pdf");
    expect((await app.inject({ method: "DELETE", url: `/templates/${id}` })).statusCode).toBe(200);
    expect((await app.inject({ method: "DELETE", url: "/templates/base:compraventa" })).statusCode).toBe(403);
    const noFields = await app.inject({ method: "POST", url: "/templates", ...(await form([["x.txt", Buffer.from("Sin huecos")]])) });
    expect(noFields.statusCode).toBe(400);
  });
});
