/**
 * JSON canónico: claves ordenadas, sin espacios. Garantiza que el mismo
 * objeto produce siempre los mismos bytes, requisito para firmarlo.
 * Solo admite los tipos que usamos en los recibos (string, number entero, objetos, arrays).
 */
export function canonicalize(value: unknown): string {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) throw new Error("Solo se admiten enteros en el JSON canónico");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalize).join(",")}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalize(v)}`).join(",")}}`;
  }
  throw new Error(`Tipo no admitido en JSON canónico: ${typeof value}`);
}
