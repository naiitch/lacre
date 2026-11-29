import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import multipart from "@fastify/multipart";
import fastifyStatic from "@fastify/static";
import { join } from "node:path";
import type { KeyProvider } from "./keystore.js";
import { sha256Hex, signDocument, verifyDocument } from "./signing.js";
import type { Extractor } from "./extraction.js";
import { analyzeDocument } from "./analysis.js";
import type { Timestamp, TimestampService } from "./timestamp.js";
import type { AnchorProof, AuditLog } from "./audit.js";
import type { AutoAnchor } from "./auto-anchor.js";
import { completedEmail, inviteEmail, type Mailer } from "./mail.js";
import type { DocumentTextReader } from "./ocr.js";
import { verifyEnvelope, type EnvelopeStore, type SignerInput } from "./envelopes.js";

export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_CLOCK_SKEW_MS = 10 * 60_000;
// Un recibo conjunto lleva un sello RFC 3161 (~8 KB) por firmante más el del sobre.
const MAX_FIELD_BYTES = 256 * 1024;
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
      // Si un campo supera fieldSize, busboy lo corta en silencio: mejor fallar claro.
      if (part.valueTruncated) throw httpError(413, `El campo '${part.fieldname}' es demasiado grande`);
      out.fields[part.fieldname] = String(part.value);
    }
  }
  return out;
}

function sanitizeName(name: string): string {
  return (name || "documento.pdf").replace(/[^\p{L}\p{N}._ -]/gu, "_").slice(0, 200);
}

/** /envelopes/sign/<id>.<secreto>/pdf → /envelopes/sign/<id>.***\/pdf (el id no es secreto). */
export function redactUrl(url: string): string {
  return url.replace(/(\/envelopes\/(?:sign|admin)\/)([A-Za-z0-9_-]+)\.[A-Za-z0-9_-]+/g, "$1$2.***");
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
  keys: KeyProvider,
  opts: {
    logger?: boolean;
    extractor?: Extractor;
    timestamps?: TimestampService;
    audit?: AuditLog;
    envelopes?: EnvelopeStore;
    autoAnchor?: AutoAnchor;
    mailer?: Mailer;
    /** Lector de texto con OCR para escaneados (compartido con el extractor). */
    textReader?: DocumentTextReader;
    /** URL pública para los enlaces de los correos. Nunca se toma de la cabecera Host. */
    appUrl?: string;
  } = {},
): FastifyInstance {
  const app = Fastify({
    // Los tokens de los sobres van en la ruta: nunca deben acabar en los logs.
    logger: opts.logger ? { serializers: { req: (req) => ({ method: req.method, url: redactUrl(req.url) }) } } : false,
    bodyLimit: MAX_FILE_BYTES + MAX_FIELD_BYTES + 64 * 1024,
  });

  app.register(multipart, {
    limits: { fileSize: MAX_FILE_BYTES, files: 1, fields: 5, fieldSize: MAX_FIELD_BYTES },
    throwFileSizeLimit: true,
  });

  // Interfaz web (public/). Las rutas de la API tienen prioridad.
  app.register(fastifyStatic, { root: join(import.meta.dirname, "..", "public") });

  app.get("/health", async () => ({ ok: true }));

  /** Qué IA está configurada y clave activa; la interfaz lo muestra en la barra lateral. */
  app.get("/status", async () => ({
    ai: opts.extractor?.info ?? (opts.extractor ? { provider: "custom", model: "?", local: true } : null),
    mail: opts.mailer ? opts.mailer.mode : null,
    activeKid: keys.activeKid,
    maxFileBytes: MAX_FILE_BYTES,
  }));

  /** Claves públicas, para que cualquiera verifique sin depender de este servidor. */
  app.get("/keys", async () => ({ keys: keys.listPublic() }));

  app.post("/sign", async (req, reply) => {
    const { file } = await readUpload(req);
    if (!file) throw httpError(400, "Falta el archivo (campo 'file')");
    assertPdf(file.data);
    const receipt = await signDocument(keys, file.data, file.name);
    // Sello de tiempo externo sobre la firma. Si ninguna TSA responde, el recibo sale
    // sin sello (válido, pero la fecha solo la acredita este servidor).
    const timestamp = await opts.timestamps?.stamp(receipt.signature);
    await opts.audit?.append("sign", {
      fileName: receipt.fileName,
      documentHash: receipt.documentHash,
      size: receipt.size,
      kid: receipt.kid,
      tsa: timestamp?.tsa ?? null,
    });
    return reply.code(201).send(timestamp ? { ...receipt, timestamp } : receipt);
  });

  /** Análisis con IA previo a firmar. No firma nada: solo ayuda a revisar. */
  app.post("/analyze", async (req, reply) => {
    if (!opts.extractor) throw httpError(503, "Extracción con IA no configurada (falta credencial de Anthropic)");
    const { file } = await readUpload(req);
    if (!file) throw httpError(400, "Falta el archivo (campo 'file')");
    assertPdf(file.data);
    const result = await analyzeDocument(opts.extractor, file.data, opts.textReader);
    await opts.audit?.append("analyze", {
      documentHash: sha256Hex(file.data),
      status: result.status === "ok" ? "ok" : result.reason,
      model: result.status === "ok" ? result.model : (opts.extractor.info?.model ?? null),
    });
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
    // Recibo conjunto de un sobre (varios firmantes).
    if ((receipt as { type?: string })?.type === "envelope") {
      const r = await verifyEnvelope(keys, file.data, receipt, opts.timestamps);
      await opts.audit?.append("verify", {
        documentHash: sha256Hex(file.data),
        result: r.valid ? "valido" : r.reason,
        timestamp: "sobre",
      });
      return r;
    }

    const result = verifyDocument(keys, file.data, receipt);
    const timestamp = result.valid ? await checkTimestamp(receipt as Record<string, unknown>) : undefined;
    await opts.audit?.append("verify", {
      documentHash: sha256Hex(file.data),
      result: result.valid ? "valido" : result.reason,
      timestamp: timestamp === undefined ? null : timestamp === null ? "sin_sello" : timestamp.valid ? "valido" : timestamp.reason,
    });
    return result.valid ? { ...result, timestamp } : result;
  });

  // ---------------- Sobres (varios firmantes) ----------------
  const appUrl = (opts.appUrl ?? "http://localhost:3000").replace(/\/+$/, "");
  const envelopes = () => {
    if (!opts.envelopes) throw httpError(503, "Sobres no configurados");
    return opts.envelopes;
  };

  app.post("/envelopes", async (req, reply) => {
    const { file, fields } = await readUpload(req);
    if (!file) throw httpError(400, "Falta el archivo (campo 'file')");
    assertPdf(file.data);
    let signers: unknown;
    try {
      signers = JSON.parse(fields.signers ?? "");
    } catch {
      throw httpError(400, "Falta la lista de firmantes (campo 'signers', JSON)");
    }
    const message = (fields.message ?? "").trim().slice(0, 1000) || undefined;
    const created = envelopes().create(file.data, file.name, signers as SignerInput[], { notifyEmail: fields.notifyEmail });
    await opts.audit?.append("envelope_create", {
      envelopeId: created.envelopeId,
      fileName: file.name,
      documentHash: created.documentHash,
      signers: created.signers.length,
    });

    let deliveries: Delivery[] | undefined;
    if (fields.sendInvites === "true") {
      if (!opts.mailer) throw httpError(503, "Correo no configurado");
      const names = created.signers.map((s) => s.name);
      deliveries = await sendInvites(created.envelopeId, file.name, created.documentHash, created.signers, names, message, false);
    }
    return reply.code(201).send({ ...created, deliveries });
  });

  /** Recordatorio a quienes faltan: enlaces nuevos (los anteriores dejan de valer) y, si hay correo, se envían. */
  app.post<TokenParams & { Body: { message?: unknown } }>("/envelopes/admin/:token/remind", async (req) => {
    const r = envelopes().rotatePending(req.params.token);
    const message = typeof req.body?.message === "string" ? req.body.message.trim().slice(0, 1000) || undefined : undefined;
    const deliveries = opts.mailer
      ? await sendInvites(r.envelopeId, r.fileName, r.documentHash, r.renewed, r.allSigners, message, true)
      : undefined;
    return { renewed: r.renewed.map((s) => ({ name: s.name, email: s.email, url: signLink(s.token) })), deliveries };
  });

  type Delivery = { email: string; sent: boolean; error?: string };
  const signLink = (token: string) => `${appUrl}/#firmar=${token}`;

  async function sendInvites(
    envelopeId: string,
    fileName: string,
    documentHash: string,
    to: { name: string; email: string; token: string }[],
    allNames: string[],
    message: string | undefined,
    reminder: boolean,
  ): Promise<Delivery[]> {
    const results = await Promise.allSettled(
      to.map((s) =>
        opts.mailer!.send({
          to: s.email,
          ...inviteEmail({
            signerName: s.name,
            fileName,
            documentHash,
            link: signLink(s.token),
            others: allNames.filter((n) => n !== s.name),
            message,
            reminder,
          }),
        }),
      ),
    );
    const out: Delivery[] = [];
    for (const [i, s] of to.entries()) {
      const r = results[i]!;
      const ok = r.status === "fulfilled";
      await opts.audit?.append("envelope_invite", { envelopeId, to: s.email, ok, reminder });
      out.push(ok ? { email: s.email, sent: true } : { email: s.email, sent: false, error: String((r as PromiseRejectedResult).reason?.message ?? r) });
    }
    return out;
  }

  type TokenParams = { Params: { token: string } };
  app.get<TokenParams>("/envelopes/admin/:token", async (req) => envelopes().adminView(req.params.token));
  app.get<TokenParams>("/envelopes/sign/:token", async (req) => envelopes().signerView(req.params.token));

  const sendPdf = (reply: FastifyReply, { data, fileName }: { data: Buffer; fileName: string }) =>
    reply
      .header("content-type", "application/pdf")
      .header("content-disposition", `inline; filename*=UTF-8''${encodeURIComponent(fileName)}`)
      .header("x-content-type-options", "nosniff")
      .send(data);
  app.get<TokenParams>("/envelopes/admin/:token/pdf", async (req, reply) => sendPdf(reply, envelopes().pdf(req.params.token, "admin")));
  app.get<TokenParams>("/envelopes/sign/:token/pdf", async (req, reply) => sendPdf(reply, envelopes().pdf(req.params.token, "signer")));

  app.post<TokenParams & { Body: { typedName?: unknown; consent?: unknown } }>("/envelopes/sign/:token", async (req) => {
    const typedName = typeof req.body?.typedName === "string" ? req.body.typedName : "";
    const result = await envelopes().sign(req.params.token, typedName, req.body?.consent === true);
    const a = result.attestation;
    await opts.audit?.append("envelope_sign", { envelopeId: a.envelopeId, signer: a.signer.email, tsa: a.timestamp?.tsa ?? null });
    if (result.complete) await opts.audit?.append("envelope_complete", { envelopeId: a.envelopeId, documentHash: a.documentHash });

    // Documento completo: el recibo conjunto a cada firmante (y a quien creó el sobre).
    // Si el correo falla, la firma ya está hecha: no la deshacemos.
    if (result.completion && opts.mailer) {
      const c = result.completion;
      const recipients = [...c.signers, ...(c.notifyEmail ? [{ name: "", email: c.notifyEmail }] : [])];
      const receiptJson = JSON.stringify(c.receipt, null, 2);
      const names = c.signers.map((s) => s.name);
      const sent = await Promise.allSettled(
        recipients.map((r) => opts.mailer!.send({ to: r.email, ...completedEmail({ name: r.name || "hola", fileName: c.fileName, signers: names, receiptJson }) })),
      );
      await opts.audit?.append("envelope_notify", {
        envelopeId: a.envelopeId,
        sent: sent.filter((s) => s.status === "fulfilled").length,
        failed: sent.filter((s) => s.status === "rejected").length,
      });
    }
    return { signedAt: a.signedAt, timestamped: !!a.timestamp, complete: result.complete };
  });

  // ---------------- Auditoría ----------------
  app.get<{ Querystring: { limit?: string } }>("/audit", async (req) => {
    if (!opts.audit) throw httpError(503, "Auditoría no configurada");
    const limit = Math.min(500, Math.max(1, Number(req.query.limit ?? 50) || 50));
    return { entries: opts.audit.tail(limit) };
  });

  app.get("/audit/verify", async () => {
    if (!opts.audit) throw httpError(503, "Auditoría no configurada");
    return opts.audit.verify(opts.timestamps);
  });

  /** Sella la cabeza del log. Devuelve la prueba para guardarla fuera del servidor. */
  app.post("/audit/anchor", async (_req, reply) => {
    if (!opts.audit || !opts.timestamps) throw httpError(503, "Auditoría o sellado no configurados");
    // Con anclaje automático, el manual pasa por él: no se solapan y la prueba se copia fuera.
    const proof = opts.autoAnchor ? await opts.autoAnchor.anchorNow("manual") : await opts.audit.anchor(opts.timestamps);
    if (!proof) throw httpError(502, "Ninguna autoridad de sellado respondió (o el registro está vacío)");
    return reply.code(201).send(proof);
  });

  /** Estado del anclaje automático y revisión de las pruebas externas. */
  app.get("/audit/auto", async () => {
    if (!opts.autoAnchor) return { enabled: false };
    return { enabled: true, ...opts.autoAnchor.status() };
  });

  /** Comprueba una prueba de anclaje guardada: delata si se han borrado entradas del final. */
  app.post<{ Body: AnchorProof }>("/audit/check-proof", async (req) => {
    if (!opts.audit) throw httpError(503, "Auditoría no configurada");
    const p = req.body;
    if (!p || typeof p.seq !== "number" || typeof p.headHash !== "string") throw httpError(400, "Prueba no válida");
    return { status: opts.audit.checkProof(p) };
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
