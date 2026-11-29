/**
 * Registro de auditoría encadenado y firmado (append-only, JSON por línea).
 *
 * Cada entrada incluye el hash de la anterior (`prev`) y se firma con la clave
 * Ed25519 activa. Consecuencias:
 *  - Cambiar, borrar o reordenar una entrada intermedia rompe la cadena.
 *  - Reescribir el log entero exige la clave privada (las firmas no cuadrarían).
 *  - Borrar las últimas entradas NO se detecta solo con la cadena: para eso están
 *    los anclajes (sello de tiempo RFC 3161 sobre la cabeza) que el usuario guarda fuera.
 *
 * Privacidad: solo se guardan hashes, nombres de archivo, kids y resultados.
 * Nunca el contenido del documento ni datos del visitante (IP, navegador...).
 */
import { createHash, verify } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { canonicalize } from "./canonical.js";
import type { KeyProvider } from "./keystore.js";
import type { Timestamp, TimestampService } from "./timestamp.js";

export type AuditEvent =
  | "service_start"
  | "sign"
  | "verify"
  | "analyze"
  | "anchor"
  | "envelope_create"
  | "envelope_sign"
  | "envelope_complete"
  | "envelope_invite"
  | "envelope_notify";
export type AuditData = Record<string, string | number | boolean | null>;

interface Unsigned {
  seq: number;
  at: string;
  event: AuditEvent;
  data: AuditData;
  prev: string;
  kid: string;
}
export interface AuditEntry extends Unsigned {
  hash: string;
  sig: string;
}

export interface AnchorProof {
  seq: number; // entrada anclada (la cabeza en ese momento)
  headHash: string;
  timestamp: Timestamp;
}

export type ChainCheck =
  | { valid: true; entries: number; headHash: string; anchors: number; lastAnchorAt?: string }
  | { valid: false; entries: number; brokenAt: number; reason: ChainFailure };

export type ChainFailure =
  | "linea_ilegible"
  | "secuencia_rota"
  | "enlace_roto"
  | "hash_incorrecto"
  | "clave_desconocida"
  | "firma_invalida"
  | "anclaje_invalido";

export const GENESIS = "0".repeat(64);
const hashOf = (u: Unsigned) => createHash("sha256").update(canonicalize(u)).digest("hex");
/** Lo que se envía a la TSA al anclar: los bytes de la cabeza, en base64. */
export const anchorPayload = (headHash: string) => Buffer.from(headHash, "hex").toString("base64");

export class AuditLog {
  private head: { seq: number; hash: string };
  private readonly listeners: ((e: AuditEntry) => void)[] = [];

  /** Avisa de cada entrada nueva (lo usa el anclaje automático). */
  onAppend(fn: (e: AuditEntry) => void): void {
    this.listeners.push(fn);
  }

  /** Número de la última entrada (-1 si está vacío). */
  get headSeq(): number {
    return this.head.seq;
  }

  /** Último anclaje registrado, buscando desde el final. */
  lastAnchor(): AuditEntry | undefined {
    const lines = this.readLines();
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const e = JSON.parse(lines[i]!) as AuditEntry;
        if (e.event === "anchor") return e;
      } catch {
        // ignorar líneas dañadas aquí; verify() las señala
      }
    }
    return undefined;
  }

  constructor(
    private readonly path: string,
    private readonly keys: KeyProvider,
    private readonly now: () => Date = () => new Date(),
  ) {
    mkdirSync(dirname(path), { recursive: true });
    this.head = { seq: -1, hash: GENESIS };
    const last = this.readLines().at(-1);
    if (last) {
      try {
        const e = JSON.parse(last) as AuditEntry;
        this.head = { seq: e.seq, hash: e.hash };
      } catch {
        // Última línea dañada: seguimos encadenando desde la anterior que sea legible;
        // verify() lo señalará igualmente.
      }
    }
  }

  /**
   * Añade una entrada. La firma puede ser remota (Vault), así que es asíncrona;
   * una cola garantiza que las entradas se encadenan de una en una y en orden,
   * aunque lleguen varias a la vez.
   */
  append(event: AuditEvent, data: AuditData = {}): Promise<AuditEntry> {
    const at = this.now().toISOString(); // hora de llegada, no de escritura
    const run = this.queue.then(() => this.write(event, data, at));
    this.queue = run.catch(() => undefined); // un fallo no bloquea las siguientes
    return run;
  }
  private queue: Promise<unknown> = Promise.resolve();

  /** Espera a que se escriba todo lo pendiente. */
  flush(): Promise<unknown> {
    return this.queue;
  }

  private async write(event: AuditEvent, data: AuditData, at: string): Promise<AuditEntry> {
    const kid = this.keys.activeKid;
    const u: Unsigned = { seq: this.head.seq + 1, at, event, data, prev: this.head.hash, kid };
    const hash = hashOf(u);
    const sig = (await this.keys.sign(kid, Buffer.from(hash, "hex"))).toString("base64");
    const entry: AuditEntry = { ...u, hash, sig };
    appendFileSync(this.path, JSON.stringify(entry) + "\n");
    this.head = { seq: entry.seq, hash };
    for (const fn of this.listeners) {
      try {
        fn(entry);
      } catch {
        // Un oyente que falla no debe impedir registrar.
      }
    }
    return entry;
  }

  /** Últimas `limit` entradas, de la más reciente a la más antigua. */
  tail(limit = 50): AuditEntry[] {
    return this.readLines()
      .slice(-limit)
      .reverse()
      .flatMap((l) => {
        try {
          return [JSON.parse(l) as AuditEntry];
        } catch {
          return [];
        }
      });
  }

  /** Recorre todo el log comprobando secuencia, enlaces, hashes, firmas y anclajes. */
  async verify(timestamps?: TimestampService): Promise<ChainCheck> {
    const lines = this.readLines();
    let prev = GENESIS;
    const hashes: string[] = [];
    let anchors = 0;
    let lastAnchorAt: string | undefined;
    const fail = (i: number, reason: ChainFailure): ChainCheck => ({ valid: false, entries: lines.length, brokenAt: i, reason });

    for (let i = 0; i < lines.length; i++) {
      let e: AuditEntry;
      try {
        e = JSON.parse(lines[i]!) as AuditEntry;
      } catch {
        return fail(i, "linea_ilegible");
      }
      if (e.seq !== i) return fail(i, "secuencia_rota");
      if (e.prev !== prev) return fail(i, "enlace_roto");
      const { hash, sig, ...unsigned } = e;
      if (hashOf(unsigned) !== hash) return fail(i, "hash_incorrecto");
      const pub = this.keys.getPublic(e.kid);
      if (!pub) return fail(i, "clave_desconocida");
      if (!verify(null, Buffer.from(hash, "hex"), pub, Buffer.from(sig, "base64"))) return fail(i, "firma_invalida");

      if (e.event === "anchor") {
        // El anclaje certifica la entrada `headSeq`: debe existir ANTES en la cadena con
        // ese hash exacto, y el sello de la TSA debe corresponder a ese hash. No exigimos
        // que vaya justo detrás: versiones anteriores podían escribirlo una o dos entradas
        // más tarde (si llegaba algo mientras se esperaba a la TSA) y la prueba sigue siendo válida.
        const sealed = e.data.headSeq;
        const headHash = e.data.headHash;
        if (
          typeof sealed !== "number" || !Number.isInteger(sealed) || sealed < 0 || sealed >= i ||
          typeof headHash !== "string" || hashes[sealed] !== headHash || typeof e.data.token !== "string"
        ) {
          return fail(i, "anclaje_invalido");
        }
        if (timestamps) {
          const check = await timestamps.verify(e.data.token, anchorPayload(headHash));
          if (!check.valid) return fail(i, "anclaje_invalido");
        }
        anchors++;
        lastAnchorAt = typeof e.data.genTime === "string" ? e.data.genTime : undefined;
      }
      hashes.push(hash);
      prev = hash;
    }
    return { valid: true, entries: lines.length, headHash: prev, anchors, lastAnchorAt };
  }

  /**
   * Sella la cabeza actual con una TSA y lo registra. Devuelve la prueba, que conviene
   * guardar fuera del servidor: si alguien borra el final del log, la prueba lo delata.
   */
  anchor(timestamps: TimestampService): Promise<AnchorProof | undefined> {
    // Todo dentro de la cola: si entrara otra entrada mientras esperamos a la TSA,
    // el anclaje quedaría detrás de ella y ya no enlazaría con la cabeza sellada.
    const run = this.queue.then(async () => {
      const { seq, hash } = this.head;
      if (seq < 0) return undefined;
      const ts = await timestamps.stamp(anchorPayload(hash));
      if (!ts) return undefined;
      await this.write("anchor", { headSeq: seq, headHash: hash, tsa: ts.tsa, genTime: ts.genTime, token: ts.token }, this.now().toISOString());
      return { seq, headHash: hash, timestamp: ts };
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Comprueba una prueba de anclaje guardada fuera contra el log actual. */
  checkProof(proof: AnchorProof): "presente" | "ausente" | "distinta" {
    const line = this.readLines()[proof.seq];
    if (!line) return "ausente"; // el log es más corto: han borrado entradas
    try {
      return (JSON.parse(line) as AuditEntry).hash === proof.headHash ? "presente" : "distinta";
    } catch {
      return "distinta";
    }
  }

  private readLines(): string[] {
    if (!existsSync(this.path)) return [];
    return readFileSync(this.path, "utf8").split("\n").filter((l) => l.trim());
  }
}
