import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EnvelopeStore, verifyEnvelope, type EnvelopeReceipt } from "../src/envelopes.js";
import { KeyStore } from "../src/keystore.js";
import { buildServer } from "../src/server.js";
import type { TimestampService } from "../src/timestamp.js";

let dir: string;
let keys: KeyStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "env-"));
  keys = new KeyStore(join(dir, "keys"), "passphrase-de-prueba-larga");
  keys.init();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const pdf = Buffer.from("%PDF-1.7\nContrato entre Ana y Luis\n%%EOF");
const people = [
  { name: "Ana García", email: "ana@example.com" },
  { name: "Luis Pérez", email: "luis@example.com" },
];

// TSA falsa y lenta (para provocar la carrera entre dos firmas simultáneas).
const slowTsa: TimestampService = {
  stamp: async (sig) => {
    await new Promise((r) => setTimeout(r, 30));
    return { tsa: "http://falsa", genTime: new Date().toISOString(), token: Buffer.from(sig).toString("base64") };
  },
  verify: async (t, sig) =>
    Buffer.from(t, "base64").toString() === sig
      ? { valid: true, genTime: new Date().toISOString(), trusted: true, tsaName: "Falsa" }
      : { valid: false, reason: "sello_no_corresponde" },
};

const store = () => new EnvelopeStore(join(dir, "envelopes"), keys, slowTsa);

describe("EnvelopeStore", () => {
  it("flujo completo: cada uno firma con su enlace y el sobre se cierra", async () => {
    const s = store();
    const c = s.create(pdf, "contrato.pdf", people);
    expect(c.signers).toHaveLength(2);

    const v = s.signerView(c.signers[0]!.token);
    expect(v).toMatchObject({ fileName: "contrato.pdf", me: { name: "Ana García" }, complete: false });
    expect(JSON.stringify(v)).not.toContain("luis@example.com"); // no ve los emails de los demás

    expect((await s.sign(c.signers[0]!.token, "ana garcía", true)).complete).toBe(false);
    expect((await s.sign(c.signers[1]!.token, "Luis   Pérez", true)).complete).toBe(true);

    const admin = s.adminView(c.adminToken);
    expect(admin.complete).toBe(true);
    const r = await verifyEnvelope(keys, pdf, admin.receipt, slowTsa);
    expect(r).toMatchObject({ valid: true, signers: [{ name: "Ana García" }, { name: "Luis Pérez" }] });
  });

  it("dos firmas simultáneas no se pisan", async () => {
    const s = store();
    const c = s.create(pdf, "contrato.pdf", people);
    const [a, b] = await Promise.all([
      s.sign(c.signers[0]!.token, "Ana García", true),
      s.sign(c.signers[1]!.token, "Luis Pérez", true),
    ]);
    expect([a.complete, b.complete].filter(Boolean)).toHaveLength(1);
    expect(s.adminView(c.adminToken).signers.every((x) => x.signedAt)).toBe(true);
  });

  it("valida nombre escrito, consentimiento y doble firma", async () => {
    const s = store();
    const c = s.create(pdf, "c.pdf", people);
    const t = c.signers[0]!.token;
    await expect(s.sign(t, "Otra Persona", true)).rejects.toMatchObject({ statusCode: 400 });
    await expect(s.sign(t, "Ana García", false)).rejects.toMatchObject({ statusCode: 400 });
    await s.sign(t, "Ana García", true);
    await expect(s.sign(t, "Ana García", true)).rejects.toMatchObject({ statusCode: 409 });
  });

  it("rechaza tokens falsos sin revelar si el sobre existe", async () => {
    const s = store();
    const c = s.create(pdf, "c.pdf", people);
    const id = c.envelopeId;
    for (const t of [`${id}.falso`, "noexiste12345678.x", "../../etc/passwd", c.adminToken]) {
      expect(() => s.signerView(t)).toThrow("Enlace de firma no válido o caducado");
    }
    expect(() => s.adminView(c.signers[0]!.token)).toThrow("Sobre no encontrado");
  });

  it("no guarda los tokens en claro", async () => {
    const s = store();
    const c = s.create(pdf, "c.pdf", people);
    const json = readFileSync(join(dir, "envelopes", `${c.envelopeId}.json`), "utf8");
    for (const t of [c.adminToken, ...c.signers.map((x) => x.token)]) expect(json).not.toContain(t.split(".")[1]);
  });

  it("valida la lista de firmantes", async () => {
    const s = store();
    expect(() => s.create(pdf, "c.pdf", [])).toThrow();
    expect(() => s.create(pdf, "c.pdf", [{ name: "A", email: "a@b.c" }])).toThrow("nombre");
    expect(() => s.create(pdf, "c.pdf", [{ name: "Ana", email: "no-es-email" }])).toThrow("Email");
    expect(() => s.create(pdf, "c.pdf", [people[0]!, { ...people[1]!, email: people[0]!.email }])).toThrow("repetidos");
  });

  it("no deja firmar si el PDF guardado ha sido alterado en el servidor", async () => {
    const s = store();
    const c = s.create(pdf, "c.pdf", people);
    const pdfFile = readdirSync(join(dir, "envelopes")).find((f) => f.endsWith(".pdf"))!;
    writeFileSync(join(dir, "envelopes", pdfFile), Buffer.from("%PDF-1.7\notro\n%%EOF"));
    await expect(s.sign(c.signers[0]!.token, "Ana García", true)).rejects.toMatchObject({ statusCode: 500 });
  });
});

describe("verifyEnvelope detecta manipulaciones", () => {
  async function completed(): Promise<EnvelopeReceipt> {
    const s = store();
    const c = s.create(pdf, "c.pdf", people);
    await s.sign(c.signers[0]!.token, "Ana García", true);
    await s.sign(c.signers[1]!.token, "Luis Pérez", true);
    return structuredClone(s.adminView(c.adminToken).receipt!);
  }

  it("documento modificado", async () => {
    const r = await completed();
    expect(await verifyEnvelope(keys, Buffer.from("%PDF-1.7\nOtro\n%%EOF"), r)).toMatchObject({ valid: false, reason: "documento_modificado" });
  });

  it("firmante eliminado del recibo", async () => {
    const r = await completed();
    r.signers.pop();
    r.attestations.pop();
    r.attestationsDetail.pop();
    expect(await verifyEnvelope(keys, pdf, r)).toMatchObject({ valid: false, reason: "firma_invalida" });
  });

  it("nombre de un firmante cambiado en la atestación", async () => {
    const r = await completed();
    r.attestationsDetail[1]!.signer.name = "Impostor";
    expect(await verifyEnvelope(keys, pdf, r)).toMatchObject({ valid: false, reason: "atestacion_invalida", signer: "Luis Pérez" });
  });

  it("atestación de otro sobre colada en este", async () => {
    const r = await completed();
    const other = await completed();
    r.attestationsDetail[0] = other.attestationsDetail[0]!;
    expect(await verifyEnvelope(keys, pdf, r)).toMatchObject({ valid: false, reason: "atestacion_invalida" });
  });

  it("recibo mal formado", async () => {
    expect(await verifyEnvelope(keys, pdf, { type: "envelope" })).toMatchObject({ valid: false, reason: "recibo_mal_formado" });
  });
});

describe("tamaño de los recibos", () => {
  async function verifyWith(receiptJson: string) {
    const app = buildServer(keys);
    const fd = new FormData();
    fd.append("receipt", receiptJson);
    fd.append("file", new Blob([new Uint8Array(pdf)]), "c.pdf");
    const req = new Request("http://x", { method: "POST", body: fd });
    return app.inject({ method: "POST", url: "/verify", payload: Buffer.from(await req.arrayBuffer()), headers: { "content-type": req.headers.get("content-type")! } });
  }

  it("acepta recibos grandes (sellos de varios firmantes, ~40 KB)", async () => {
    // Regresión: con fieldSize 16 KB el JSON se cortaba y se informaba como «no es JSON válido».
    const res = await verifyWith(JSON.stringify({ type: "envelope", relleno: "x".repeat(40_000) }));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ valid: false, reason: "recibo_mal_formado" });
  });

  it("rechaza con 413 un campo desmesurado en vez de cortarlo en silencio", async () => {
    const res = await verifyWith("x".repeat(300_000));
    expect(res.statusCode).toBe(413);
  });
});

describe("API de sobres", () => {
  it("crear, firmar por HTTP y verificar el recibo conjunto en /verify", async () => {
    const app = buildServer(keys, { envelopes: store(), timestamps: slowTsa });
    const fd = new FormData();
    fd.append("signers", JSON.stringify(people));
    fd.append("file", new Blob([new Uint8Array(pdf)]), "contrato.pdf");
    const req = new Request("http://x", { method: "POST", body: fd });
    const created = (
      await app.inject({ method: "POST", url: "/envelopes", payload: Buffer.from(await req.arrayBuffer()), headers: { "content-type": req.headers.get("content-type")! } })
    ).json();

    const pdfRes = await app.inject({ method: "GET", url: `/envelopes/sign/${created.signers[0].token}/pdf` });
    expect(pdfRes.headers["content-type"]).toBe("application/pdf");
    expect(pdfRes.rawPayload.equals(pdf)).toBe(true);

    for (const [i, p] of people.entries()) {
      const r = await app.inject({ method: "POST", url: `/envelopes/sign/${created.signers[i].token}`, payload: { typedName: p.name, consent: true } });
      expect(r.statusCode).toBe(200);
    }
    const receipt = (await app.inject({ method: "GET", url: `/envelopes/admin/${created.adminToken}` })).json().receipt;

    const vfd = new FormData();
    vfd.append("receipt", JSON.stringify(receipt));
    vfd.append("file", new Blob([new Uint8Array(pdf)]), "contrato.pdf");
    const vreq = new Request("http://x", { method: "POST", body: vfd });
    const v = (
      await app.inject({ method: "POST", url: "/verify", payload: Buffer.from(await vreq.arrayBuffer()), headers: { "content-type": vreq.headers.get("content-type")! } })
    ).json();
    expect(v).toMatchObject({ valid: true, type: "envelope", signers: [{ timestamp: { valid: true } }, { timestamp: { valid: true } }] });
  });
});

describe("logs", () => {
  it("no escriben los secretos de los enlaces", async () => {
    const { redactUrl } = await import("../src/server.js");
    expect(redactUrl("/envelopes/sign/ptPmjFGg3SC6mL75.yFXM2abc_-/pdf")).toBe("/envelopes/sign/ptPmjFGg3SC6mL75.***/pdf");
    expect(redactUrl("/envelopes/admin/abcDEF0123456789.secreto/remind")).toBe("/envelopes/admin/abcDEF0123456789.***/remind");
    expect(redactUrl("/verify")).toBe("/verify");
  });
});
