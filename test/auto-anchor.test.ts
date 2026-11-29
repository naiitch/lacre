import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuditLog } from "../src/audit.js";
import { AutoAnchor, autoAnchorConfig, type AutoAnchorConfig } from "../src/auto-anchor.js";
import { KeyStore } from "../src/keystore.js";
import type { TimestampService } from "../src/timestamp.js";

let dir: string;
let keys: KeyStore;
let logPath: string;
let proofsDir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "anchor-"));
  keys = new KeyStore(join(dir, "keys"), "passphrase-de-prueba-larga");
  keys.init();
  logPath = join(dir, "audit", "audit.log");
  proofsDir = join(dir, "externo");
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

function fakeTsa() {
  let calls = 0;
  let up = true;
  const tsa: TimestampService = {
    stamp: async (p) => {
      calls++;
      return up ? { tsa: "http://falsa", genTime: new Date().toISOString(), token: Buffer.from(p).toString("base64") } : undefined;
    },
    verify: async (t, p) =>
      Buffer.from(t, "base64").toString() === p
        ? { valid: true, genTime: new Date().toISOString(), trusted: true, tsaName: "Falsa" }
        : { valid: false, reason: "sello_no_corresponde" },
  };
  return { tsa, calls: () => calls, setUp: (v: boolean) => (up = v) };
}

const cfg = (over: Partial<AutoAnchorConfig> = {}): AutoAnchorConfig => ({
  everyMinutes: 0, everyEvents: 0, onEnvelopeComplete: true, proofsDir, ...over,
});
const settle = () => new Promise((r) => setTimeout(r, 0));
const anchors = (log: AuditLog) => log.tail(500).filter((e) => e.event === "anchor").length;

describe("AutoAnchor", () => {
  it("ancla al llegar a N eventos y copia la prueba fuera", async () => {
    const log = new AuditLog(logPath, keys);
    const t = fakeTsa();
    new AutoAnchor(log, t.tsa, cfg({ everyEvents: 3 }));
    await log.append("sign", {});
    await log.append("sign", {});
    await settle();
    expect(anchors(log)).toBe(0);
    await log.append("sign", {});
    await settle();
    expect(anchors(log)).toBe(1);
    const files = readdirSync(proofsDir);
    expect(files).toContain("ultimo-anclaje.json");
    expect(files.filter((f) => f.startsWith("anclaje-"))).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(proofsDir, "ultimo-anclaje.json"), "utf8"))).toMatchObject({ seq: 2 });
  });

  it("ancla al cerrarse un sobre aunque no se llegue a N", async () => {
    const log = new AuditLog(logPath, keys);
    new AutoAnchor(log, fakeTsa().tsa, cfg({ everyEvents: 100 }));
    await log.append("envelope_complete", { envelopeId: "x" });
    await settle();
    expect(anchors(log)).toBe(1);
  });

  it("ancla por tiempo solo si hubo actividad nueva", async () => {
    vi.useFakeTimers();
    const log = new AuditLog(logPath, keys);
    const t = fakeTsa();
    const a = new AutoAnchor(log, t.tsa, cfg({ everyMinutes: 60 }));
    a.start();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(t.calls()).toBe(0); // registro vacío: nada que anclar
    await log.append("sign", {});
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(anchors(log)).toBe(1);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(t.calls()).toBe(1); // sin actividad nueva no vuelve a anclar
    a.stop();
  });

  it("si la TSA falla, deja la actividad pendiente y reintenta", async () => {
    const log = new AuditLog(logPath, keys);
    const t = fakeTsa();
    const a = new AutoAnchor(log, t.tsa, cfg({ everyEvents: 2 }));
    t.setUp(false);
    await log.append("sign", {});
    await log.append("sign", {});
    await settle();
    expect(anchors(log)).toBe(0);
    expect(a.status()).toMatchObject({ pendingEvents: 2, lastError: expect.stringContaining("autoridad") });
    t.setUp(true);
    await log.append("sign", {});
    await settle();
    expect(anchors(log)).toBe(1);
    expect(a.status()).toMatchObject({ pendingEvents: 0 });
    expect(a.status().lastError).toBeUndefined();
  });

  it("no solapa anclajes simultáneos", async () => {
    const log = new AuditLog(logPath, keys);
    const a = new AutoAnchor(log, fakeTsa().tsa, cfg());
    await log.append("sign", {});
    const [p1, p2] = await Promise.all([a.anchorNow(), a.anchorNow()]);
    expect(p1).toBe(p2);
    expect(anchors(log)).toBe(1);
  });

  it("recupera la actividad pendiente tras un reinicio", async () => {
    const log = new AuditLog(logPath, keys);
    await log.append("sign", {});
    await log.append("verify", {});
    const reopened = new AuditLog(logPath, keys);
    expect(new AutoAnchor(reopened, fakeTsa().tsa, cfg()).status().pendingEvents).toBe(2);
  });

  it("las pruebas externas delatan que se borró el final del registro", async () => {
    const log = new AuditLog(logPath, keys);
    const a = new AutoAnchor(log, fakeTsa().tsa, cfg());
    for (let i = 0; i < 5; i++) await log.append("sign", { i });
    await a.anchorNow();
    expect(a.checkProofs()).toMatchObject({ total: 1, presente: 1, problems: [] });

    // Alguien trunca el registro en el servidor...
    const lines = readFileSync(logPath, "utf8").trim().split("\n");
    writeFileSync(logPath, lines.slice(0, 3).join("\n") + "\n");
    // ...la cadena que queda es coherente, pero la prueba externa lo delata.
    expect((await new AuditLog(logPath, keys).verify()).valid).toBe(true);
    expect(new AutoAnchor(new AuditLog(logPath, keys), fakeTsa().tsa, cfg()).checkProofs()).toMatchObject({
      ausente: 1,
      problems: [{ seq: 4, status: "ausente" }],
    });
  });

  it("lee la configuración del entorno", async () => {
    expect(autoAnchorConfig({})).toEqual({ everyMinutes: 60, everyEvents: 20, onEnvelopeComplete: true, proofsDir: undefined });
    expect(autoAnchorConfig({ AUDIT_ANCHOR_EVERY_MIN: "0", AUDIT_ANCHOR_EVERY_EVENTS: "-3", AUDIT_ANCHOR_ON_ENVELOPE: "false", AUDIT_ANCHOR_DIR: " D:/pruebas " }))
      .toEqual({ everyMinutes: 0, everyEvents: 20, onEnvelopeComplete: false, proofsDir: "D:/pruebas" });
  });
});
