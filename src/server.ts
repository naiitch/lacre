import Fastify, { type FastifyInstance, type FastifyRequest } from "fastify";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { join } from "node:path";
import type { KeyStore } from "./keystore.js";
import { sha256Hex, signDocument, verifyDocument } from "./signing.js";
import type { Extractor } from "./extraction.js";
import { analyzeDocument } from "./analysis.js";
import type { Timestamp, TimestampService } from "./timestamp.js";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_CLOCK_SKEW_MS = 10 * 60_000;
const PDF_MAGIC = Buffer.from("%PDF-");

interface UploadParts {
  file?: { data: Buffer; name: string };
  fields: Record<string, string>;
}

/** Lee un multipart con un único archivo y campos de texto, con límites estrictos. */
async function readUpload(req: FastifyRequest): Promise<UploadParts> {
  const out: UploadParts = { fields: {} };
  for await (const part of req.parts()) {
    if (part.type === "file") {
      if (out.file) throw httpError(400, "Solo se admite un archivo");
      const data = await part.toBuffer(); // lanza si supera fileSize
      out.file = { data, name: sanitizeName(part.filename) };
    } else {
      out.fields[part.fieldname] = String(part.value);
    }
  }
  return out;
}

function sanitizeName(name: string): string {
  return (name || "documento.pdf").replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 200);
}

function httpError(statusCode: number, message: string) {
  return Object.assign(new Error(message), { statusCode });
}

function assertPdf(data: Buffer) {
  // Validamos el tipo real por los bytes, no por la extensión ni el Content-Type.
  if (data.length < PDF_MAGIC.length || !data.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) {
    throw httpError(415, "El archivo no es un PDF");
  }
}

export function buildServer(
  keys: KeyStore,
  opts: { logger?: boolean; extractor?: Extractor; timestamps?: TimestampService } = {},
): FastifyInstance {
  const app = Fastify({ logger: opts.logger ?? false, bodyLimit: MAX_FILE_BYTES + 64 * 1024 });

  app.register(multipart, {
    limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 5, fieldSize: 16 * 1024 },
    throwFileSizeLimit: true,
  });

  // Interfaz web (public/). Las rutas de la API tienen prioridad.
  app.register(fastifyStatic, { root: join(import.meta.dirname, "..", "public") });

  app.get("/health", async () => ({ ok: true }));

  /** Qué IA está configurada y clave activa; la interfaz lo muestra en la barra lateral. */
  app.get("/status", async () => ({
    ai: opts.extractor?.info ?? (opts.extractor ? { provider: "custom", model: "?", local: true } : null),
    activeKid: keys.getActive().kid,
    maxFileBytes: MAX_FILE_BYTES,
  }));

  /** Claves públicas, para que cualquiera verifique sin depender de este servidor. */
  app.get("/keys", async () => ({ keys: keys.listPublic() }));

  app.post("/sign", async (req, reply) => {
    const { file } = await readUpload(req);
    if (!file) throw httpError(400, "Falta el archivo (campo 'file')");
    assertPdf(file.data);
    const receipt = signDocument(keys, file.data, file.name);
    // Sello de tiempo externo sobre la firma. Si ninguna TSA responde, el recibo sale
    // sin sello (válido, pero la fecha solo la acredita este servidor).
    const timestamp = await opts.timestamps?.stamp(receipt.signature);
    return reply.code(201).send(timestamp ? { ...receipt, timestamp } : receipt);
  });

  /** Análisis con IA previo a firmar. No firma nada: solo ayuda a revisar. */
  app.post("/analyze", async (req, reply) => {
    if (!opts.extractor) throw httpError(503, "Extracción con IA no configurada (falta credencial de Anthropic)");
    const { file } = await readUpload(req);
    if (!file) throw httpError(400, "Falta el archivo (campo 'file')");
    assertPdf(file.data);
    const result = await analyzeDocument(opts.extractor, file.data);
    // 422 = el análisis no es fiable y requiere revisión manual; el documento puede firmarse igualmente.
    return reply.code(result.status === "ok" ? 200 : 422).send({ ...result, documentHash: sha256Hex(file.data) });
  });

  app.post("/verify", async (req) => {
    const { file, fields } = await readUpload(req);
    if (!file) throw httpError(400, "Falta el archivo (campo 'file')");
    if (!fields.receipt) throw httpError(400, "Falta el recibo (campo 'receipt')");
    let receipt: unknown;
    try {
      receipt = JSON.parse(fields.receipt);
    } catch {
      throw httpError(400, "El recibo no es JSON válido");
    }
    const result = verifyDocument(keys, file.data, receipt);
    if (!result.valid) return result;
    return { ...result, timestamp: await checkTimestamp(receipt as Record<string, unknown>) };
  });

  /** null = el recibo no trae sello. Avisa si la hora de la TSA y la del servidor difieren mucho. */
  async function checkTimestamp(receipt: Record<string, unknown>) {
    const ts = receipt.timestamp as Partial<Timestamp> | undefined;
    if (!ts || typeof ts.token !== "string") return null;
    if (!opts.timestamps) return { valid: false as const, reason: "sin_verificador" as const };
    const check = await opts.timestamps.verify(ts.token, String(receipt.signature));
    if (!check.valid) return check;
    const skewMs = Math.abs(Date.parse(check.genTime) - Date.parse(String(receipt.signedAt)));
    return { ...check, tsa: typeof ts.tsa === "string" ? ts.tsa : undefined, clockSkew: skewMs > MAX_CLOCK_SKEW_MS };
  }

  return app;
}
