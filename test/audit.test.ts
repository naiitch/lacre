import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog, type AuditEntry } from "../src/audit.js";
import { KeyStore } from "../src/keystore.js";
import { buildServer } from "../src/server.js";
import type { TimestampService } from "../src/timestamp.js";

let dir: string;
let keys: KeyStore;
let path: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "audit-"));
  keys = new KeyStore(join(dir, "keys"), "passphrase-de-prueba-larga");
  keys.init();
  path = join(dir, "audit", "audit.log");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const lines = () => readFileSync(path, "utf8").trim().split("\n");
const rewrite = (ls: string[]) => writeFileSync(path, ls.join("\n") + "\n");
const edit = (i: number, f: (e: AuditEntry) => void) => {
  const ls = lines();
  const e = JSON.parse(ls[i]!) as AuditEntry;
  f(e);
  ls[i] = JSON.stringify(e);
  rewrite(ls);
};

function seed(n = 4) {
  const log = new AuditLog(path, keys);
  for (let i = 0; i < n; i++) log.append("sign", { fileName: `doc${i}.pdf`, documentHash: "ab".repeat(32), size: 100 + i });
  return log;
}

describe("AuditLog", () => {
  it("una cadena intacta es válida y sobrevive a reinicios", async () => {
    seed(3);
    const reopened = new AuditLog(path, keys);
    reopened.append("verify", { result: "valido" });
    expect(await reopened.verify()).toMatchObject({ valid: true, entries: 4, anchors: 0 });
    expect(reopened.tail(2).map((e) => e.seq)).toEqual([3, 2]);
  });

  it("sigue siendo válida tras rotar la clave (cada entrada lleva su kid)", async () => {
    const log = seed(2);
    keys.rotate();
    log.append("sign", { fileName: "nuevo.pdf" });
    const check = await log.verify();
    expect(check.valid).toBe(true);
    expect(new Set(log.tail(3).map((e) => e.kid)).size).toBe(2);
  });

  it("detecta un dato modificado", async () => {
    const log = seed();
    edit(1, (e) => (e.data.fileName = "otro.pdf"));
    expect(await log.verify()).toMatchObject({ valid: false, brokenAt: 1, reason: "hash_incorrecto" });
  });

  it("detecta un dato modificado con el hash recalculado (sin la clave no se puede firmar)", async () => {
    const log = seed();
    const { createHash } = await import("node:crypto");
    const { canonicalize } = await import("../src/canonical.js");
    edit(2, (e) => {
      e.data.fileName = "otro.pdf";
      const { hash: _h, sig: _s, ...u } = e;
      e.hash = createHash("sha256").update(canonicalize(u)).digest("hex");
    });
    // El hash cuadra, pero entonces la firma no, y además se rompe el enlace con la siguiente.
    expect(await log.verify()).toMatchObject({ valid: false, brokenAt: 2, reason: "firma_invalida" });
  });

  it("detecta una entrada borrada en medio", async () => {
    const log = seed();
    const ls = lines();
    ls.splice(1, 1);
    rewrite(ls);
    expect(await log.verify()).toMatchObject({ valid: false, brokenAt: 1, reason: "secuencia_rota" });
  });

  it("detecta entradas reordenadas", async () => {
    const log = seed();
    const ls = lines();
    [ls[1], ls[2]] = [ls[2]!, ls[1]!];
    rewrite(ls);
    expect((await log.verify()).valid).toBe(false);
  });

  it("detecta una línea ilegible", async () => {
    const log = seed();
    const ls = lines();
    ls[2] = "{roto";
    rewrite(ls);
    expect(await log.verify()).toMatchObject({ valid: false, brokenAt: 2, reason: "linea_ilegible" });
  });

  it("detecta una entrada firmada con una clave ajena", async () => {
    const log = seed(2);
    const other = new KeyStore(join(dir, "otra"), "otra-passphrase-larga-123");
    other.init();
    new AuditLog(path, other).append("sign", { fileName: "falso.pdf" });
    expect(await log.verify()).toMatchObject({ valid: false, brokenAt: 2, reason: "clave_desconocida" });
  });

  describe("anclajes", () => {
    // TSA falsa: el "token" es el payload sellado; verify comprueba que coincide.
    const tsa: TimestampService = {
      stamp: async (p) => ({ tsa: "http://falsa", genTime: "2026-11-29T10:00:00.000Z", token: Buffer.from(p).toString("base64") }),
      verify: async (t, p) =>
        Buffer.from(t, "base64").toString() === p
          ? { valid: true, genTime: "2026-11-29T10:00:00.000Z", trusted: true, tsaName: "Falsa" }
          : { valid: false, reason: "sello_no_corresponde" },
    };

    it("ancla la cabeza y lo verifica", async () => {
      const log = seed(3);
      const proof = (await log.anchor(tsa))!;
      expect(proof).toMatchObject({ seq: 2 });
      expect(await log.verify(tsa)).toMatchObject({ valid: true, entries: 4, anchors: 1, lastAnchorAt: "2026-11-29T10:00:00.000Z" });
      expect(log.checkProof(proof)).toBe("presente");
    });

    it("una prueba guardada delata que se borró el final del log", async () => {
      const log = seed(3);
      const proof = (await log.anchor(tsa))!;
      rewrite(lines().slice(0, 2)); // borran la entrada anclada y el anclaje
      expect(log.checkProof(proof)).toBe("ausente");
      expect((await log.verify(tsa)).valid).toBe(true); // la cadena restante es coherente: por eso hace falta la prueba
    });

    it("detecta un sello de anclaje cambiado", async () => {
      const log = seed(2);
      await log.anchor(tsa);
      // No se puede editar sin romper la firma; comprobamos el caso del token que no cuadra
      // creando un anclaje legítimamente firmado pero con un token de otra cabeza.
      log.append("anchor", { headSeq: 2, headHash: log.tail(1)[0]!.hash, tsa: "x", genTime: "x", token: Buffer.from("otra").toString("base64") });
      expect(await log.verify(tsa)).toMatchObject({ valid: false, reason: "anclaje_invalido" });
    });

    it("no ancla un log vacío ni si la TSA no responde", async () => {
      const log = new AuditLog(path, keys);
      expect(await log.anchor(tsa)).toBeUndefined();
      log.append("sign", {});
      expect(await log.anchor({ ...tsa, stamp: async () => undefined })).toBeUndefined();
    });
  });
});

describe("auditoría en la API", () => {
  it("registra firmas y verificaciones, sin contenido del documento", async () => {
    const audit = new AuditLog(path, keys);
    const app = buildServer(keys, { audit });
    const pdf = Buffer.from("%PDF-1.7\nsecreto: sueldo 50.000\n%%EOF");
    const form = async (fields: Record<string, string> = {}) => {
      const fd = new FormData();
      fd.append("file", new Blob([new Uint8Array(pdf)]), "nomina.pdf");
      for (const [k, v] of Object.entries(fields)) fd.append(k, v);
      const req = new Request("http://x", { method: "POST", body: fd });
      return { payload: Buffer.from(await req.arrayBuffer()), headers: { "content-type": req.headers.get("content-type")! } };
    };
    const receipt = (await app.inject({ method: "POST", url: "/sign", ...(await form()) })).json();
    await app.inject({ method: "POST", url: "/verify", ...(await form({ receipt: JSON.stringify(receipt) })) });

    const { entries } = (await app.inject({ method: "GET", url: "/audit" })).json();
    expect(entries.map((e: AuditEntry) => e.event)).toEqual(["verify", "sign"]);
    expect(entries[0].data).toMatchObject({ result: "valido", timestamp: "sin_sello" });
    expect(readFileSync(path, "utf8")).not.toContain("sueldo");

    expect((await app.inject({ method: "GET", url: "/audit/verify" })).json()).toMatchObject({ valid: true, entries: 2 });
  });
});
