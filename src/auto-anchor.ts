/**
 * Anclaje automático del registro de auditoría.
 *
 * Cuándo ancla (lo que ocurra antes), siempre que haya actividad nueva desde el último anclaje:
 *  - cada `everyMinutes` minutos,
 *  - al acumular `everyEvents` eventos,
 *  - al cerrarse un sobre (el momento más importante).
 *
 * Cada prueba se copia a `proofsDir`, que debería estar FUERA de este servidor
 * (carpeta sincronizada, otro disco...): si alguien borra el final del registro y
 * también las pruebas locales, las copias externas siguen delatándolo.
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AnchorProof, AuditEntry, AuditLog } from "./audit.js";
import type { TimestampService } from "./timestamp.js";

export interface AutoAnchorConfig {
  everyMinutes: number; // 0 = desactivado por tiempo
  everyEvents: number; // 0 = desactivado por número de eventos
  onEnvelopeComplete: boolean;
  proofsDir?: string;
}

export interface AutoAnchorStatus {
  config: AutoAnchorConfig;
  lastAnchorAt?: string;
  lastAnchorSeq?: number;
  pendingEvents: number;
  lastError?: string;
  proofs?: ProofsReport;
}

export interface ProofsReport {
  dir: string;
  total: number;
  presente: number;
  ausente: number;
  distinta: number;
  ilegible: number;
  problems: { file: string; seq?: number; status: string }[];
}

/** Eventos que cuentan como "actividad nueva" (un anclaje no se ancla a sí mismo). */
const isActivity = (e: AuditEntry) => e.event !== "anchor";

export class AutoAnchor {
  private timer?: NodeJS.Timeout;
  private running?: Promise<AnchorProof | undefined>;
  private pending = 0;
  private lastError?: string;

  constructor(
    private readonly audit: AuditLog,
    private readonly timestamps: TimestampService,
    readonly config: AutoAnchorConfig,
    private readonly now: () => Date = () => new Date(),
  ) {
    // Actividad pendiente desde el último anclaje (por si el servidor se reinició):
    // todas las entradas posteriores a él (los anclajes nunca van seguidos de otro anclaje).
    this.pending = audit.headSeq - (audit.lastAnchor()?.seq ?? -1);

    audit.onAppend((e) => {
      if (!isActivity(e)) return;
      this.pending++;
      if (config.onEnvelopeComplete && e.event === "envelope_complete") void this.anchorNow("sobre completo");
      else if (config.everyEvents > 0 && this.pending >= config.everyEvents) void this.anchorNow("eventos");
    });
    if (config.proofsDir) mkdirSync(config.proofsDir, { recursive: true });
  }

  start(): void {
    if (this.config.everyMinutes > 0 && !this.timer) {
      this.timer = setInterval(() => {
        if (this.pending > 0) void this.anchorNow("tiempo");
      }, this.config.everyMinutes * 60_000);
      this.timer.unref(); // no impide que el proceso termine
    }
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Ancla ya. Si hay un anclaje en curso, espera a ese (no se solapan).
   * Si la TSA no responde, la actividad sigue pendiente y se reintenta en el próximo disparo.
   */
  anchorNow(_reason = "manual"): Promise<AnchorProof | undefined> {
    if (this.running) return this.running;
    this.running = (async () => {
      try {
        const proof = await this.audit.anchor(this.timestamps);
        if (!proof) {
          this.lastError = "Ninguna autoridad de sellado respondió";
          return undefined;
        }
        this.pending = 0;
        this.lastError = undefined;
        this.saveProof(proof);
        return proof;
      } catch (e) {
        this.lastError = (e as Error).message;
        return undefined;
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  /** Guarda la prueba en la carpeta externa (si hay). */
  saveProof(proof: AnchorProof): void {
    if (!this.config.proofsDir) return;
    const stamp = proof.timestamp.genTime.replace(/[:.]/g, "-");
    const body = JSON.stringify(proof, null, 2);
    writeFileSync(join(this.config.proofsDir, `anclaje-${String(proof.seq).padStart(6, "0")}-${stamp}.json`), body);
    writeFileSync(join(this.config.proofsDir, "ultimo-anclaje.json"), body);
  }

  /** Comprueba todas las pruebas de la carpeta externa contra el registro actual. */
  checkProofs(): ProofsReport | undefined {
    const dir = this.config.proofsDir;
    if (!dir || !existsSync(dir)) return undefined;
    const report: ProofsReport = { dir, total: 0, presente: 0, ausente: 0, distinta: 0, ilegible: 0, problems: [] };
    for (const file of readdirSync(dir).filter((f) => /^anclaje-.*\.json$/.test(f))) {
      report.total++;
      let proof: AnchorProof;
      try {
        proof = JSON.parse(readFileSync(join(dir, file), "utf8")) as AnchorProof;
        if (typeof proof.seq !== "number" || typeof proof.headHash !== "string") throw new Error();
      } catch {
        report.ilegible++;
        report.problems.push({ file, status: "ilegible" });
        continue;
      }
      const status = this.audit.checkProof(proof);
      report[status]++;
      if (status !== "presente") report.problems.push({ file, seq: proof.seq, status });
    }
    return report;
  }

  status(): AutoAnchorStatus {
    const last = this.audit.lastAnchor();
    return {
      config: this.config,
      lastAnchorAt: typeof last?.data.genTime === "string" ? last.data.genTime : undefined,
      lastAnchorSeq: typeof last?.data.headSeq === "number" ? last.data.headSeq : undefined,
      pendingEvents: this.pending,
      lastError: this.lastError,
      proofs: this.checkProofs(),
    };
  }
}

/**
 * AUDIT_ANCHOR_EVERY_MIN (60), AUDIT_ANCHOR_EVERY_EVENTS (20),
 * AUDIT_ANCHOR_ON_ENVELOPE (true), AUDIT_ANCHOR_DIR (sin valor = no se copian pruebas).
 */
export function autoAnchorConfig(env: NodeJS.ProcessEnv = process.env): AutoAnchorConfig {
  const num = (v: string | undefined, d: number) => {
    const n = Number(v);
    return v !== undefined && Number.isFinite(n) && n >= 0 ? n : d;
  };
  return {
    everyMinutes: num(env.AUDIT_ANCHOR_EVERY_MIN, 60),
    everyEvents: num(env.AUDIT_ANCHOR_EVERY_EVENTS, 20),
    onEnvelopeComplete: env.AUDIT_ANCHOR_ON_ENVELOPE !== "false",
    proofsDir: env.AUDIT_ANCHOR_DIR?.trim() || undefined,
  };
}
