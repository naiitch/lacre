/**
 * Plantillas de documentos con huecos para rellenar y convertir en PDF.
 *
 * Formato (texto o Markdown sencillo):
 *   - La primera línea «# Título» es el título.
 *   - Los huecos se escriben {{Nombre del campo}}; el mismo nombre se rellena una vez.
 *   - Una línea en blanco separa párrafos.
 * Las plantillas base viven en templates/base (en el repositorio); las del usuario, en
 * templates/user (fuera de git).
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PDFDocument, StandardFonts, type PDFFont } from "pdf-lib";

export interface TemplateInfo {
  id: string; // base:alquiler | user:<uuid>
  title: string;
  own: boolean;
  fields: string[];
}

const FIELD_RE = /\{\{\s*([^{}]{1,80}?)\s*\}\}/g;
const ID_RE = /^(base|user):[A-Za-z0-9_-]{1,64}$/;
export const MAX_TEMPLATE_BYTES = 100 * 1024;

export class TemplateError extends Error {
  constructor(public readonly statusCode: number, message: string) {
    super(message);
  }
}

export function templateFields(text: string): string[] {
  return [...new Set([...text.matchAll(FIELD_RE)].map((m) => m[1]!.trim()))];
}

function titleOf(text: string, fallback: string) {
  const first = text.split(/\r?\n/).find((l) => l.trim());
  return first?.startsWith("# ") ? first.slice(2).trim() : fallback;
}

export class TemplateStore {
  constructor(
    private readonly baseDir: string,
    private readonly userDir: string,
  ) {
    mkdirSync(userDir, { recursive: true });
  }

  list(): TemplateInfo[] {
    const read = (dir: string, kind: "base" | "user") =>
      existsSync(dir)
        ? readdirSync(dir).filter((f) => /\.(md|txt)$/.test(f)).map((f) => {
            const text = readFileSync(join(dir, f), "utf8");
            const id = `${kind}:${f.replace(/\.(md|txt)$/, "")}`;
            return { id, title: titleOf(text, f), own: kind === "user", fields: templateFields(text) };
          })
        : [];
    return [...read(this.baseDir, "base"), ...read(this.userDir, "user")];
  }

  get(id: string): { info: TemplateInfo; text: string } {
    if (!ID_RE.test(id)) throw new TemplateError(404, "Plantilla no encontrada");
    const [kind, name] = id.split(":") as ["base" | "user", string];
    const dir = kind === "base" ? this.baseDir : this.userDir;
    const file = ["md", "txt"].map((e) => join(dir, `${name}.${e}`)).find(existsSync);
    if (!file) throw new TemplateError(404, "Plantilla no encontrada");
    const text = readFileSync(file, "utf8");
    return { info: { id, title: titleOf(text, name), own: kind === "user", fields: templateFields(text) }, text };
  }

  /** Guarda una plantilla subida por el usuario. */
  add(text: string): TemplateInfo {
    if (Buffer.byteLength(text) > MAX_TEMPLATE_BYTES) throw new TemplateError(413, "La plantilla es demasiado grande (máx. 100 KB)");
    if (!text.trim()) throw new TemplateError(400, "La plantilla está vacía");
    if (!templateFields(text).length) throw new TemplateError(400, "La plantilla no tiene huecos: márcalos así {{Nombre del campo}}");
    const name = randomUUID().slice(0, 8);
    writeFileSync(join(this.userDir, `${name}.md`), text);
    return this.get(`user:${name}`).info;
  }

  remove(id: string) {
    const { info } = this.get(id);
    if (!info.own) throw new TemplateError(403, "Las plantillas incluidas no se pueden borrar");
    const name = id.slice(5);
    for (const e of ["md", "txt"]) rmSync(join(this.userDir, `${name}.${e}`), { force: true });
  }

  /** Rellena los huecos y genera el PDF. Todos los campos son obligatorios. */
  async render(id: string, values: Record<string, unknown>): Promise<{ pdf: Buffer; title: string }> {
    const { info, text } = this.get(id);
    const missing = info.fields.filter((f) => typeof values[f] !== "string" || !(values[f] as string).trim());
    if (missing.length) throw new TemplateError(400, `Faltan campos: ${missing.join(", ")}`);
    const filled = text.replace(FIELD_RE, (_, f: string) => String(values[f.trim()]).trim().slice(0, 500));
    return { pdf: await textToPdf(filled), title: info.title };
  }
}

/* ---------------------------- PDF a partir de texto ---------------------------- */

// Las fuentes estándar de PDF solo cubren WinAnsi (español incluido). Lo demás se sustituye.
const REPLACE: Record<string, string> = { "–": "-", "—": "-", "−": "-", " ": " ", " ": " " };

function safe(font: PDFFont, s: string): string {
  return [...s].map((c) => {
    const r = REPLACE[c] ?? c;
    try {
      font.encodeText(r);
      return r;
    } catch {
      return "?";
    }
  }).join("");
}

export async function textToPdf(text: string): Promise<Buffer> {
  const doc = await PDFDocument.create();
  const regular = await doc.embedFont(StandardFonts.Helvetica);
  const bold = await doc.embedFont(StandardFonts.HelveticaBold);
  const [W, H, M] = [595.28, 841.89, 64]; // A4 en puntos, margen
  let page = doc.addPage([W, H]);
  let y = H - M;

  const line = (s: string, font: PDFFont, size: number) => {
    if (y < M + size) {
      page = doc.addPage([W, H]);
      y = H - M;
    }
    page.drawText(s, { x: M, y: y - size, size, font });
    y -= size * 1.45;
  };
  const wrap = (s: string, font: PDFFont, size: number) => {
    const words = safe(font, s).split(/\s+/).filter(Boolean);
    let cur = "";
    for (const w of words) {
      const next = cur ? `${cur} ${w}` : w;
      if (font.widthOfTextAtSize(next, size) > W - 2 * M && cur) {
        line(cur, font, size);
        cur = w;
      } else cur = next;
    }
    if (cur) line(cur, font, size);
  };

  const paragraphs = text.replace(/\r\n/g, "\n").split(/\n\s*\n/);
  for (const p of paragraphs) {
    const t = p.trim();
    if (!t) continue;
    if (t.startsWith("# ")) wrap(t.slice(2), bold, 16);
    else if (t.startsWith("## ")) wrap(t.slice(3), bold, 12);
    else for (const l of t.split("\n")) wrap(l, regular, 11);
    y -= 8;
  }
  return Buffer.from(await doc.save());
}
