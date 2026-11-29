import type { Analysis } from "./extraction.js";

/** Normaliza para comparar: Unicode NFC, minúsculas, espacios y comillas unificados. */
function normalize(s: string): string {
  return s
    .normalize("NFC")
    .toLowerCase()
    .replace(/[“”«»"]/g, '"')
    .replace(/[‘’']/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Devuelve las citas del análisis que NO aparecen literalmente en el texto del PDF.
 * Una cita inventada es la señal más clara de que el modelo ha alucinado ese dato.
 */
export function findUnverifiedQuotes(analysis: Analysis, documentText: string, opts: { tolerant?: boolean } = {}): string[] {
  const haystack = normalize(documentText);
  const words = opts.tolerant ? tokens(documentText) : [];
  const quotes = [
    ...analysis.parties.map((p) => p.quote),
    ...analysis.amounts.map((a) => a.quote),
    ...analysis.dates.map((d) => d.quote),
    ...analysis.risks.map((r) => r.quote),
  ];
  return quotes.filter((q) => {
    const n = normalize(q).replace(/^\.\.\.|\.\.\.$/g, "").trim();
    if (n.length === 0) return true;
    if (haystack.includes(n)) return false;
    return !(opts.tolerant && fuzzyContains(words, tokens(q)));
  });
}

/** Palabras sin tildes ni puntuación: "Penalización." → "penalizacion". */
function tokens(s: string): string[] {
  return s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/**
 * Para texto de OCR: la cita vale si existe un tramo SEGUIDO del documento en el que
 * coincide al menos el 85 % de sus palabras, en orden. Tolera letras mal reconocidas
 * ("abonar4" por "abonará") sin aceptar citas inventadas con palabras sueltas.
 */
function fuzzyContains(doc: string[], quote: string[]): boolean {
  if (quote.length < 3) return false; // citas muy cortas: solo coincidencia exacta
  const need = Math.ceil(quote.length * 0.85);
  for (let start = 0; start + quote.length <= doc.length; start++) {
    let hits = 0;
    for (let i = 0; i < quote.length; i++) if (similarWord(doc[start + i]!, quote[i]!)) hits++;
    if (hits >= need) return true;
  }
  return false;
}

/** Igual, o con una letra distinta por cada 5 (OCR: "renovar4" ≈ "renovara"). Números, exactos. */
function similarWord(a: string, b: string): boolean {
  if (a === b) return true;
  if (/^\d+$/.test(a) || /^\d+$/.test(b) || Math.min(a.length, b.length) < 4) return false;
  return levenshtein(a, b, Math.max(1, Math.floor(b.length / 5))) <= Math.max(1, Math.floor(b.length / 5));
}

/** Distancia de edición con corte temprano al superar `max`. */
function levenshtein(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j]! + 1, cur[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j]!);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length]!;
}
