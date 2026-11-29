import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { KeyStore } from "../src/keystore.js";
import { buildServer } from "../src/server.js";
import { loadTrustedRoots, TimestampClient, type TimestampService } from "../src/timestamp.js";

// Sello real de DigiCert guardado una vez, para que los tests no dependan de la red.
const fx = JSON.parse(readFileSync("test/fixtures/digicert-timestamp.json", "utf8")) as {
  signature: string;
  token: string;
  genTime: string;
};

const withRoots = new TimestampClient([], loadTrustedRoots("tsa-roots"));
const withoutRoots = new TimestampClient([], []);

describe("verificación de sellos RFC 3161 (sin red)", () => {
  it("acepta el sello real y confía en la cadena de DigiCert", async () => {
    expect(await withRoots.verify(fx.token, fx.signature)).toEqual({
      valid: true,
      genTime: fx.genTime,
      trusted: true,
      tsaName: expect.stringContaining("DigiCert"),
    });
  });

  it("sin raíces de confianza el sello es válido pero no de confianza", async () => {
    expect(await withoutRoots.verify(fx.token, fx.signature)).toMatchObject({ valid: true, trusted: false });
  });

  it("rechaza un sello aplicado a otra firma", async () => {
    const other = Buffer.from("otra firma").toString("base64");
    expect(await withRoots.verify(fx.token, other)).toEqual({ valid: false, reason: "sello_no_corresponde" });
  });

  it("rechaza un sello con bytes alterados", async () => {
    const der = Buffer.from(fx.token, "base64");
    der[der.length - 20] = der[der.length - 20]! ^ 0xff; // dentro de la firma de la TSA
    const r = await withRoots.verify(der.toString("base64"), fx.signature);
    expect(r.valid).toBe(false);
  });

  it("rechaza basura", async () => {
    expect(await withRoots.verify("no-es-un-sello", fx.signature)).toEqual({ valid: false, reason: "sello_mal_formado" });
  });

  it("sin TSA configurada, stamp devuelve undefined sin lanzar", async () => {
    expect(await withRoots.stamp(fx.signature)).toBeUndefined();
  });

  it("prueba la siguiente TSA si la primera falla", async () => {
    const calls: string[] = [];
    const f = (async (url: string) => {
      calls.push(url);
      return new Response("caída", { status: 503 });
    }) as unknown as typeof fetch;
    const c = new TimestampClient(["http://a", "http://b"], [], f);
    expect(await c.stamp(fx.signature)).toBeUndefined();
    expect(calls).toEqual(["http://a", "http://b"]);
  });
});

describe("sello en /sign y /verify", () => {
  let dir: string;
  let keys: KeyStore;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "firma-"));
    keys = new KeyStore(dir, "passphrase-de-prueba-larga");
    keys.init();
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  // TSA falsa: "sella" devolviendo un token que codifica la firma; verify lo comprueba.
  const fakeTsa = (genTime: (signedAt: Date) => Date = (d) => d): TimestampService => ({
    stamp: async (sig) => ({ tsa: "http://falsa", genTime: genTime(new Date()).toISOString(), token: Buffer.from(sig).toString("base64") }),
    verify: async (token, sig) =>
      Buffer.from(token, "base64").toString() === sig
        ? { valid: true, genTime: genTime(new Date()).toISOString(), trusted: true, tsaName: "Falsa" }
        : { valid: false, reason: "sello_no_corresponde" },
  });

  async function form(fields: Record<string, string>, data: Buffer) {
    const fd = new FormData();
    fd.append("file", new Blob([new Uint8Array(data)]), "c.pdf");
    for (const [k, v] of Object.entries(fields)) fd.append(k, v);
    const req = new Request("http://local", { method: "POST", body: fd });
    return { payload: Buffer.from(await req.arrayBuffer()), headers: { "content-type": req.headers.get("content-type")! } };
  }
  const pdf = Buffer.from("%PDF-1.7\ncontrato\n%%EOF");

  it("añade el sello al recibo y lo verifica", async () => {
    const app = buildServer(keys, { timestamps: fakeTsa() });
    const receipt = (await app.inject({ method: "POST", url: "/sign", ...(await form({}, pdf)) })).json();
    expect(receipt.timestamp).toMatchObject({ tsa: "http://falsa" });
    const v = (await app.inject({ method: "POST", url: "/verify", ...(await form({ receipt: JSON.stringify(receipt) }, pdf)) })).json();
    expect(v).toMatchObject({ valid: true, timestamp: { valid: true, trusted: true, clockSkew: false } });
  });

  it("detecta un sello cambiado por el de otra firma", async () => {
    const app = buildServer(keys, { timestamps: fakeTsa() });
    const receipt = (await app.inject({ method: "POST", url: "/sign", ...(await form({}, pdf)) })).json();
    receipt.timestamp.token = Buffer.from("otra").toString("base64");
    const v = (await app.inject({ method: "POST", url: "/verify", ...(await form({ receipt: JSON.stringify(receipt) }, pdf)) })).json();
    // El documento sigue siendo íntegro; el sello, no.
    expect(v).toMatchObject({ valid: true, timestamp: { valid: false, reason: "sello_no_corresponde" } });
  });

  it("avisa si la hora de la TSA y la del servidor difieren más de 10 min", async () => {
    const app = buildServer(keys, { timestamps: fakeTsa((d) => new Date(d.getTime() + 60 * 60_000)) });
    const receipt = (await app.inject({ method: "POST", url: "/sign", ...(await form({}, pdf)) })).json();
    const v = (await app.inject({ method: "POST", url: "/verify", ...(await form({ receipt: JSON.stringify(receipt) }, pdf)) })).json();
    expect(v.timestamp).toMatchObject({ valid: true, clockSkew: true });
  });

  it("sin TSA disponible firma igualmente, sin sello", async () => {
    const app = buildServer(keys, { timestamps: { stamp: async () => undefined, verify: fakeTsa().verify } });
    const receipt = (await app.inject({ method: "POST", url: "/sign", ...(await form({}, pdf)) })).json();
    expect(receipt.timestamp).toBeUndefined();
    const v = (await app.inject({ method: "POST", url: "/verify", ...(await form({ receipt: JSON.stringify(receipt) }, pdf)) })).json();
    expect(v).toMatchObject({ valid: true, timestamp: null });
  });
});
