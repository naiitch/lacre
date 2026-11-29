import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { canonicalize } from "../src/canonical.js";
import { KeyStore } from "../src/keystore.js";
import { buildServer } from "../src/server.js";
import { signDocument, verifyDocument, type Receipt } from "../src/signing.js";

const PASS = "passphrase-de-prueba-larga";
const pdf = (text: string) => Buffer.from(`%PDF-1.7\n${text}\n%%EOF`);

let dir: string;
let keys: KeyStore;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "firma-"));
  keys = new KeyStore(dir, PASS);
  keys.init();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("canonicalize", () => {
  it("ordena claves y es estable", async () => {
    expect(canonicalize({ b: 1, a: { d: "x", c: [2, 1] } })).toBe('{"a":{"c":[2,1],"d":"x"},"b":1}');
  });
  it("rechaza números no enteros", async () => {
    expect(() => canonicalize({ x: 1.5 })).toThrow();
  });
});

describe("firma y verificación", () => {
  const doc = pdf("Presupuesto: 1200 EUR");

  it("verifica un documento íntegro", async () => {
    const r = await signDocument(keys, doc, "presupuesto.pdf");
    expect(verifyDocument(keys, doc, r)).toMatchObject({ valid: true, fileName: "presupuesto.pdf" });
  });

  it("detecta un documento modificado (un solo byte)", async () => {
    const r = await signDocument(keys, doc, "p.pdf");
    const tampered = Buffer.from(doc);
    const i = tampered.length - 8;
    tampered[i] = tampered[i]! ^ 1;
    expect(verifyDocument(keys, tampered, r)).toEqual({ valid: false, reason: "documento_modificado" });
  });

  it("detecta un recibo con la fecha alterada", async () => {
    const r = await signDocument(keys, doc, "p.pdf");
    const forged: Receipt = { ...r, signedAt: "2020-01-01T00:00:00.000Z" };
    expect(verifyDocument(keys, doc, forged)).toEqual({ valid: false, reason: "firma_invalida" });
  });

  it("detecta un recibo con el hash cambiado a otro documento", async () => {
    const r = await signDocument(keys, doc, "p.pdf");
    const other = pdf("Presupuesto: 800 EUR");
    const otherReceipt = await signDocument(keys, other, "p.pdf");
    const forged = { ...r, documentHash: otherReceipt.documentHash, size: other.length };
    expect(verifyDocument(keys, other, forged)).toEqual({ valid: false, reason: "firma_invalida" });
  });

  it("rechaza claves desconocidas y kids con path traversal", async () => {
    const r = await signDocument(keys, doc, "p.pdf");
    expect(verifyDocument(keys, doc, { ...r, kid: "0".repeat(32) }).valid).toBe(false);
    expect(verifyDocument(keys, doc, { ...r, kid: "../../etc/passwd" })).toEqual({
      valid: false,
      reason: "clave_desconocida",
    });
  });

  it("rechaza recibos mal formados", async () => {
    expect(verifyDocument(keys, doc, null)).toEqual({ valid: false, reason: "recibo_mal_formado" });
    expect(verifyDocument(keys, doc, { foo: 1 })).toEqual({ valid: false, reason: "recibo_mal_formado" });
  });

  it("los recibos antiguos siguen siendo válidos tras rotar la clave", async () => {
    const old = await signDocument(keys, doc, "p.pdf");
    const newKid = keys.rotate();
    expect(newKid).not.toBe(old.kid);
    expect(verifyDocument(keys, doc, old).valid).toBe(true);
    expect((await signDocument(keys, doc, "p.pdf")).kid).toBe(newKid);
  });

  it("recarga la clave cifrada desde disco", async () => {
    const r = await signDocument(keys, doc, "p.pdf");
    const reloaded = new KeyStore(dir, PASS);
    expect(reloaded.init()).toBe(r.kid);
    expect(verifyDocument(reloaded, doc, await signDocument(reloaded, doc, "p.pdf")).valid).toBe(true);
    expect(() => new KeyStore(dir, "otra-passphrase-incorrecta").init()).toThrow();
  });
});

async function multipart(fields: Record<string, string>, file?: { data: Buffer; name: string }) {
  const fd = new FormData();
  if (file) fd.append("file", new Blob([new Uint8Array(file.data)]), file.name);
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  const req = new Request("http://local", { method: "POST", body: fd });
  return {
    payload: Buffer.from(await req.arrayBuffer()),
    headers: { "content-type": req.headers.get("content-type")! },
  };
}

describe("API HTTP", () => {
  it("firma y verifica de extremo a extremo", async () => {
    const app = buildServer(keys);
    const doc = pdf("Contrato");
    const signRes = await app.inject({ method: "POST", url: "/sign", ...(await multipart({}, { data: doc, name: "c.pdf" })) });
    expect(signRes.statusCode).toBe(201);
    const receipt = signRes.json();

    const ok = await app.inject({
      method: "POST",
      url: "/verify",
      ...(await multipart({ receipt: JSON.stringify(receipt) }, { data: doc, name: "c.pdf" })),
    });
    expect(ok.json()).toMatchObject({ valid: true });

    const bad = await app.inject({
      method: "POST",
      url: "/verify",
      ...(await multipart({ receipt: JSON.stringify(receipt) }, { data: pdf("Contrato!"), name: "c.pdf" })),
    });
    expect(bad.json()).toEqual({ valid: false, reason: "documento_modificado" });

    const pub = await app.inject({ method: "GET", url: "/keys" });
    expect(pub.json().keys[0].kid).toBe(receipt.kid);
    await app.close();
  });

  it("rechaza archivos que no son PDF", async () => {
    const app = buildServer(keys);
    const res = await app.inject({
      method: "POST",
      url: "/sign",
      ...(await multipart({}, { data: Buffer.from("MZ ejecutable"), name: "x.pdf" })),
    });
    expect(res.statusCode).toBe(415);
    await app.close();
  });
});
