/**
 * Compara dos versiones de un documento: qué texto se ha añadido y qué se ha quitado.
 * Sirve, por ejemplo, cuando te devuelven un contrato «con pequeños cambios».
 */
import { createHash } from "node:crypto";
import { diffWords } from "diff";

export interface ComparePart {
  text: string;
  change: "same" | "added" | "removed";
}

export interface CompareResult {
  identical: boolean; // mismos bytes: el mismo archivo exacto
  sameText: boolean; // distinto archivo, mismo texto (p. ej. otro programa lo regeneró)
  added: number; // palabras añadidas
  removed: number; // palabras quitadas
  parts: ComparePart[];
}

// Solo cuentan como palabras los trozos con letras o números (una coma suelta no).
const words = (s: string) => s.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export function compareTexts(before: string, after: string): Omit<CompareResult, "identical"> {
  const norm = (s: string) => s.replace(/[ \t]+/g, " ").replace(/\s*\n\s*/g, "\n").trim();
  // diffWords ignora las diferencias de espacios: un salto de línea distinto no es un cambio
  // de contenido (el PDF reparte las líneas según la longitud del texto).
  const parts: ComparePart[] = diffWords(norm(before), norm(after)).map((p) => ({
    text: p.value,
    change: p.added ? "added" : p.removed ? "removed" : "same",
  }));
  const added = parts.filter((p) => p.change === "added").reduce((n, p) => n + words(p.text), 0);
  const removed = parts.filter((p) => p.change === "removed").reduce((n, p) => n + words(p.text), 0);
  return { sameText: added === 0 && removed === 0, added, removed, parts };
}

export async function comparePdfs(
  a: Buffer,
  b: Buffer,
  readText: (pdf: Buffer) => Promise<{ text: string }>,
): Promise<CompareResult> {
  const [ta, tb] = await Promise.all([readText(a), readText(b)]);
  return { identical: sha(a) === sha(b), ...compareTexts(ta.text, tb.text) };
}
