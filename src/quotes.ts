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
export function findUnverifiedQuotes(analysis: Analysis, documentText: string): string[] {
  const haystack = normalize(documentText);
  const quotes = [
    ...analysis.parties.map((p) => p.quote),
    ...analysis.amounts.map((a) => a.quote),
    ...analysis.dates.map((d) => d.quote),
    ...analysis.risks.map((r) => r.quote),
  ];
  return quotes.filter((q) => {
    const n = normalize(q).replace(/^\.\.\.|\.\.\.$/g, "").trim();
    return n.length === 0 || !haystack.includes(n);
  });
}
