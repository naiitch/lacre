/**
 * Copia de cada recibo emitido, para poder descargarlo otra vez (desde Auditoría) y
 * verificarlo con un código QR. Un recibo no es secreto: contiene la huella del PDF,
 * no el documento.
 *
 * Identificadores: la huella SHA-256 del PDF (firma individual) o «env-<id>» (sobre).
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ID_RE = /^([0-9a-f]{64}|env-[A-Za-z0-9_-]{16})$/;

export interface ReceiptSummary {
  id: string;
  type: "single" | "envelope";
  fileName: string;
  date: string;
  signers?: string[];
}

export class ReceiptStore {
  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true });
  }

  /** Guarda el recibo y devuelve su identificador. */
  save(input: object): string {
    const receipt = input as Record<string, unknown>;
    const id = receipt.type === "envelope" ? `env-${receipt.envelopeId}` : String(receipt.documentHash);
    if (!ID_RE.test(id)) throw new Error("Recibo sin identificador válido");
    writeFileSync(join(this.dir, `${id}.json`), JSON.stringify(receipt, null, 2));
    return id;
  }

  get(id: string): Record<string, unknown> | undefined {
    if (!ID_RE.test(id)) return undefined; // también evita rutas como ../../
    const path = join(this.dir, `${id}.json`);
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>) : undefined;
  }

  list(): ReceiptSummary[] {
    return readdirSync(this.dir)
      .filter((f) => f.endsWith(".json"))
      .flatMap((f) => {
        const id = f.slice(0, -5);
        const r = this.get(id);
        if (!r) return [];
        const envelope = r.type === "envelope";
        return [{
          id,
          type: envelope ? ("envelope" as const) : ("single" as const),
          fileName: String(r.fileName),
          date: String(envelope ? r.completedAt : r.signedAt),
          ...(envelope ? { signers: (r.signers as { name: string }[]).map((s) => s.name) } : {}),
        }];
      })
      .sort((a, b) => b.date.localeCompare(a.date));
  }
}
