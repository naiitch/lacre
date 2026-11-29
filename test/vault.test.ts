import { generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../src/audit.js";
import { signDocument, verifyDocument } from "../src/signing.js";
import { VaultKeyStore } from "../src/vault-keystore.js";

/**
 * Vault simulado: imita la API de Transit (keys, rotate, sign) con claves Ed25519
 * reales, para probar el adaptador sin un Vault de verdad.
 */
function fakeVault(token = "s.token-de-prueba") {
  const versions: { pub: KeyObject; priv: KeyObject }[] = [];
  let exists = false;
  const calls: string[] = [];
  const raw = (pub: KeyObject) => pub.export({ type: "spki", format: "der" }).subarray(-32).toString("base64");
  const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

  const f = (async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    calls.push(`${init?.method} ${u.pathname}`);
    if ((init?.headers as Record<string, string>)["X-Vault-Token"] !== token) return json(403, { errors: ["permission denied"] });
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    if (u.pathname === "/v1/transit/keys/lacre" && init?.method === "GET") {
      if (!exists) return json(404, { errors: [] });
      return json(200, {
        data: {
          type: "ed25519",
          latest_version: versions.length,
          keys: Object.fromEntries(versions.map((v, i) => [String(i + 1), { public_key: raw(v.pub) }])),
        },
      });
    }
    if (u.pathname === "/v1/transit/keys/lacre" && init?.method === "POST") {
      exists = true;
      versions.push(gen());
      return new Response(null, { status: 204 });
    }
    if (u.pathname === "/v1/transit/keys/lacre/rotate") {
      versions.push(gen());
      return new Response(null, { status: 204 });
    }
    if (u.pathname === "/v1/transit/sign/lacre") {
      const v = body.key_version ?? versions.length;
      const sig = sign(null, Buffer.from(body.input, "base64"), versions[v - 1]!.priv).toString("base64");
      return json(200, { data: { signature: `vault:v${v}:${sig}`, key_version: v } });
    }
    return json(404, { errors: ["ruta desconocida"] });
  }) as unknown as typeof fetch;

  function gen() {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    return { pub: publicKey, priv: privateKey };
  }
  return { fetch: f, calls };
}

let dir: string;
beforeEach(() => (dir = mkdtempSync(join(tmpdir(), "vault-"))));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const cfg = { addr: "http://vault.test:8200/", token: "s.token-de-prueba" };
const doc = Buffer.from("%PDF-1.7\ncontrato\n%%EOF");

describe("VaultKeyStore", () => {
  it("crea la clave si no existe, firma y los recibos verifican", async () => {
    const v = fakeVault();
    const keys = new VaultKeyStore(cfg, join(dir, "public"), v.fetch);
    const kid = await keys.init();
    expect(kid).toMatch(/^[0-9a-f]{32}$/);
    expect(v.calls).toContain("POST /v1/transit/keys/lacre");

    const r = await signDocument(keys, doc, "c.pdf");
    expect(r.kid).toBe(kid);
    expect(verifyDocument(keys, doc, r)).toMatchObject({ valid: true });
    // La pública queda archivada en disco para verificar sin Vault.
    expect(readdirSync(join(dir, "public"))).toEqual([`${kid}.pem`]);
  });

  it("rotar crea un kid nuevo y los recibos antiguos siguen verificando", async () => {
    const v = fakeVault();
    const keys = new VaultKeyStore(cfg, join(dir, "public"), v.fetch);
    const k1 = await keys.init();
    const old = await signDocument(keys, doc, "c.pdf");
    const k2 = await keys.rotate();
    expect(k2).not.toBe(k1);
    expect((await signDocument(keys, doc, "c.pdf")).kid).toBe(k2);
    expect(verifyDocument(keys, doc, old).valid).toBe(true);
    // Y sin Vault, con solo el archivo de públicas, también.
    const offline = new VaultKeyStore(cfg, join(dir, "public"), (async () => { throw new Error("sin red"); }) as unknown as typeof fetch);
    expect(verifyDocument(offline, doc, old).valid).toBe(true);
  });

  it("el registro de auditoría funciona firmando con Vault", async () => {
    const keys = new VaultKeyStore(cfg, join(dir, "public"), fakeVault().fetch);
    await keys.init();
    const log = new AuditLog(join(dir, "audit.log"), keys);
    await Promise.all([log.append("sign", {}), log.append("verify", {}), log.append("sign", {})]);
    expect(await log.verify()).toMatchObject({ valid: true, entries: 3 });
  });

  it("token incorrecto: error claro y sin filtrar el token", async () => {
    const keys = new VaultKeyStore({ ...cfg, token: "s.equivocado" }, join(dir, "public"), fakeVault().fetch);
    const err = await keys.init().catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect(String((err as Error).message)).toMatch(/403/);
    expect(String((err as Error).message)).not.toContain("s.equivocado");
  });

  it("rechaza una firma de Vault que no verifica", async () => {
    const v = fakeVault();
    const keys = new VaultKeyStore(cfg, join(dir, "public"), v.fetch);
    await keys.init();
    const evil = (async (url: string, init?: RequestInit) =>
      new URL(url).pathname.includes("/sign/")
        ? new Response(JSON.stringify({ data: { signature: `vault:v1:${Buffer.alloc(64).toString("base64")}` } }), { status: 200 })
        : v.fetch(url, init)) as unknown as typeof fetch;
    const tampered = new VaultKeyStore(cfg, join(dir, "public"), evil);
    await tampered.init();
    await expect(signDocument(tampered, doc, "c.pdf")).rejects.toThrow("no verifica");
  });

  it("no acepta nombres de clave con rutas", () => {
    expect(() => new VaultKeyStore({ ...cfg, keyName: "../sys" }, join(dir, "p"))).toThrow();
  });
});
