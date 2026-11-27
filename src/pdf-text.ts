import { extractText, getDocumentProxy } from "unpdf";

/** Texto plano del PDF (todas las páginas). Incluye texto invisible: es intencionado,
 *  así la IA puede señalar instrucciones ocultas en suspiciousContent. */
export async function extractPdfText(pdf: Buffer): Promise<string> {
  const doc = await getDocumentProxy(new Uint8Array(pdf));
  const { text } = await extractText(doc, { mergePages: true });
  return text;
}
