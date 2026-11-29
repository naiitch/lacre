/**
 * Sobres: un documento que firman varias personas.
 *
 * Flujo: quien crea el sobre sube el PDF y la lista de firmantes; cada firmante
 * recibe un enlace con un secreto propio. Al firmar escribe su nombre y acepta;
 * el servidor emite una ATESTACIÓN firmada con Ed25519 (y sellada en el tiempo)
 * que vincula a esa persona con la huella exacta del PDF. Cuando firman todos, el
 * sobre se cierra con un recibo que encadena todas las atestaciones.
 *
 * Identidad: el firmante se identifica por poseer su enlace (firma electrónica
 * simple). Para avanzada/cualificada haría falta verificar identidad (eIDAS).
 *
 * Secretos: solo se guarda el SHA-256 de cada token; los enlaces se muestran una vez.
 */
import { createHash, randomBytes, sign, timingSafeEqual, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalize } from "./canonical.js";
import type { KeyStore } from "./keystore.js";
import { sha256Hex } from "./signing.js";
import type { Timestamp, TimestampCheck, TimestampService } from "./timestamp.js";

export const CONSENT_TEXT = "He leído el documento y acepto firmarlo electrónicamente.";
export const MAX_SIGNERS = 10;

export interface SignerInput {
  name: string;
  email: string;
}

/** Lo que firma el servidor por cada persona. */
interface AttestationPayload {
  type: "attestation";
  v: 1;
  envelopeId: string;
  documentHash: string;
  signer: { id: string; name: string; email: string };
  typedName: string;
  consent: string;
  signedAt: string;
  kid: string;
}
export interface Attestation extends AttestationPayload {
  signature: string;
  timestamp?: Timestamp;
}

interface EnvelopePayload {
  type: "envelope";
  v: 1;
  envelopeId: string;
  documentHash: string;
  fileName: string;
  size: number;
  createdAt: string;
  completedAt: string;
  signers: { id: string; name: string; email: string }[];
  attestations: string[]; // firmas de cada atestación, en el orden de signers
  kid: string;
}
export interface EnvelopeReceipt extends EnvelopePayload {
  signature: string;
  timestamp?: Timestamp;
  attestationsDetail: Attestation[];
}

interface StoredSigner extends SignerInput {
  id: string;
  tokenHash: string;
  attestation?: Attestation;
}
interface StoredEnvelope {
  id: string;
  createdAt: string;
  fileName: string;
  size: number;
  documentHash: string;
  adminTokenHash: string;
  signers: StoredSigner[];
  receipt?: EnvelopeReceipt;
  notifyEmail?: string; // quien crea el sobre, para recibir el recibo conjunto
}

export class EnvelopeError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

const tokenHash = (secret: string) => createHash("sha256").update(secret).digest("hex");
const newSecret = () => randomBytes(24).toString("base64url");
const ID_RE = /^[A-Za-z0-9_-]{16}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const normalizeName = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();

function safeEqualHex(a: string, b: string) {
  const x = Buffer.from(a, "hex");
  const y = Buffer.from(b, "hex");
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Lo que ve un firmante (sin secretos ni emails de los demás). */
export interface SignerView {
  envelopeId: string;
  fileName: string;
  size: number;
  documentHash: string;
  createdAt: string;
  me: { name: string; email: string; signedAt?: string };
  signers: { name: string; signed: boolean }[];
  complete: boolean;
  consentText: string;
}

/** Lo que ve quien creó el sobre. */
export interface AdminView {
  envelopeId: string;
  fileName: string;
  documentHash: string;
  createdAt: string;
  signers: { name: string; email: string; signedAt?: string }[];
  complete: boolean;
  receipt?: EnvelopeReceipt;
}

export class EnvelopeStore {
  constructor(
    private readonly dir: string,
    private readonly keys: KeyStore,
    private readonly timestamps?: TimestampService,
    private readonly now: () => Date = () => new Date(),
  ) {
    mkdirSync(dir, { recursive: true });
  }

  /** Crea el sobre. Devuelve los tokens en claro: es la única vez que existen. */
  create(pdf: Buffer, fileName: string, signers: SignerInput[], opts: { notifyEmail?: string } = {}) {
    const clean = validateSigners(signers);
    const notifyEmail = opts.notifyEmail?.trim().toLowerCase() || undefined;
    if (notifyEmail && !EMAIL_RE.test(notifyEmail)) throw new EnvelopeError(400, `Email no válido: ${notifyEmail}`);
    const id = randomBytes(12).toString("base64url");
    const adminSecret = newSecret();
    const links = clean.map((s, i) => ({ ...s, id: `s${i + 1}`, secret: newSecret() }));
    const env: StoredEnvelope = {
      id,
      createdAt: this.now().toISOString(),
      fileName,
      size: pdf.length,
      documentHash: sha256Hex(pdf),
      adminTokenHash: tokenHash(adminSecret),
      signers: links.map((l) => ({ id: l.id, name: l.name, email: l.email, tokenHash: tokenHash(l.secret) })),
      ...(notifyEmail ? { notifyEmail } : {}),
    };
    writeFileSync(this.pdfPath(id), pdf);
    this.save(env);
    return {
      envelopeId: id,
      documentHash: env.documentHash,
      adminToken: `${id}.${adminSecret}`,
      signers: links.map((l) => ({ name: l.name, email: l.email, token: `${id}.${l.secret}` })),
    };
  }

  signerView(token: string): SignerView {
    const { env, signer } = this.bySignerToken(token);
    return {
      envelopeId: env.id,
      fileName: env.fileName,
      size: env.size,
      documentHash: env.documentHash,
      createdAt: env.createdAt,
      me: { name: signer.name, email: signer.email, signedAt: signer.attestation?.signedAt },
      signers: env.signers.map((s) => ({ name: s.name, signed: !!s.attestation })),
      complete: !!env.receipt,
      consentText: CONSENT_TEXT,
    };
  }

  /** PDF del sobre, para el firmante o para quien lo creó. */
  pdf(token: string, as: "signer" | "admin"): { data: Buffer; fileName: string } {
    const env = as === "admin" ? this.byAdminToken(token) : this.bySignerToken(token).env;
    return { data: readFileSync(this.pdfPath(env.id)), fileName: env.fileName };
  }

  adminView(adminToken: string): AdminView {
    const env = this.byAdminToken(adminToken);
    return {
      envelopeId: env.id,
      fileName: env.fileName,
      documentHash: env.documentHash,
      createdAt: env.createdAt,
      signers: env.signers.map((s) => ({ name: s.name, email: s.email, signedAt: s.attestation?.signedAt })),
      complete: !!env.receipt,
      receipt: env.receipt,
    };
  }

  /** Firma de una persona. Si es la última, cierra el sobre y emite el recibo conjunto. */
  async sign(token: string, typedName: string, consent: boolean) {
    const id = token.split(".")[0] ?? "";
    // Cerrojo por sobre: entre leer y guardar esperamos a la TSA, y dos firmas
    // simultáneas se pisarían (la segunda borraría la primera).
    const prev = this.locks.get(id) ?? Promise.resolve();
    const run = prev.then(() => this.signLocked(token, typedName, consent));
    const tail = run.catch(() => undefined);
    this.locks.set(id, tail);
    try {
      return await run;
    } finally {
      if (this.locks.get(id) === tail) this.locks.delete(id);
    }
  }
  private readonly locks = new Map<string, Promise<unknown>>();

  private async signLocked(token: string, typedName: string, consent: boolean) {
    const { env, signer } = this.bySignerToken(token);
    if (signer.attestation) throw new EnvelopeError(409, "Ya has firmado este documento");
    if (!consent) throw new EnvelopeError(400, "Debes aceptar el texto de consentimiento");
    if (normalizeName(typedName) !== normalizeName(signer.name)) {
      throw new EnvelopeError(400, "Escribe tu nombre completo tal como aparece en la invitación");
    }
    // El PDF guardado no puede haber cambiado desde que se creó el sobre.
    if (sha256Hex(readFileSync(this.pdfPath(env.id))) !== env.documentHash) {
      throw new EnvelopeError(500, "El documento del sobre ha sido alterado en el servidor");
    }

    const { kid, privateKey } = this.keys.getActive();
    const payload: AttestationPayload = {
      type: "attestation",
      v: 1,
      envelopeId: env.id,
      documentHash: env.documentHash,
      signer: { id: signer.id, name: signer.name, email: signer.email },
      typedName: typedName.trim(),
      consent: CONSENT_TEXT,
      signedAt: this.now().toISOString(),
      kid,
    };
    const signature = sign(null, Buffer.from(canonicalize(payload)), privateKey).toString("base64");
    const timestamp = await this.timestamps?.stamp(signature);
    signer.attestation = { ...payload, signature, ...(timestamp ? { timestamp } : {}) };

    if (env.signers.every((s) => s.attestation)) env.receipt = await this.close(env);
    this.save(env);
    return {
      attestation: signer.attestation,
      complete: !!env.receipt,
      // Para avisar a todos al completar (lo usa el servidor para el correo final).
      completion: env.receipt
        ? { receipt: env.receipt, fileName: env.fileName, notifyEmail: env.notifyEmail, signers: env.signers.map(({ name, email }) => ({ name, email })) }
        : undefined,
    };
  }

  /**
   * Genera enlaces nuevos para quienes aún no han firmado (los anteriores dejan de
   * funcionar). Es la única forma de "reenviar": los tokens solo se guardan como hash.
   */
  rotatePending(adminToken: string) {
    const env = this.byAdminToken(adminToken);
    if (env.receipt) throw new EnvelopeError(409, "El sobre ya está completo");
    const renewed = env.signers
      .filter((s) => !s.attestation)
      .map((s) => {
        const secret = newSecret();
        s.tokenHash = tokenHash(secret);
        return { name: s.name, email: s.email, token: `${env.id}.${secret}` };
      });
    this.save(env);
    return {
      envelopeId: env.id,
      fileName: env.fileName,
      documentHash: env.documentHash,
      allSigners: env.signers.map((s) => s.name),
      renewed,
    };
  }

  /** Recibo conjunto: firma el sobre completo, incluidas las firmas de cada atestación. */
  private async close(env: StoredEnvelope): Promise<EnvelopeReceipt> {
    const { kid, privateKey } = this.keys.getActive();
    const attestations = env.signers.map((s) => s.attestation!);
    const payload: EnvelopePayload = {
      type: "envelope",
      v: 1,
      envelopeId: env.id,
      documentHash: env.documentHash,
      fileName: env.fileName,
      size: env.size,
      createdAt: env.createdAt,
      completedAt: this.now().toISOString(),
      signers: env.signers.map((s) => ({ id: s.id, name: s.name, email: s.email })),
      attestations: attestations.map((a) => a.signature),
      kid,
    };
    const signature = sign(null, Buffer.from(canonicalize(payload)), privateKey).toString("base64");
    const timestamp = await this.timestamps?.stamp(signature);
    return { ...payload, signature, ...(timestamp ? { timestamp } : {}), attestationsDetail: attestations };
  }

  private byAdminToken(token: string): StoredEnvelope {
    const [id, secret] = token.split(".");
    if (!id || !secret || !ID_RE.test(id) || !existsSync(this.jsonPath(id))) throw new EnvelopeError(404, "Sobre no encontrado");
    const env = this.load(id);
    if (!safeEqualHex(env.adminTokenHash, tokenHash(secret))) throw new EnvelopeError(404, "Sobre no encontrado");
    return env;
  }

  private bySignerToken(token: string): { env: StoredEnvelope; signer: StoredSigner } {
    const [id, secret] = token.split(".");
    // Mismo error para todo: no revelamos si el sobre existe.
    const notFound = new EnvelopeError(404, "Enlace de firma no válido o caducado");
    if (!id || !secret || !ID_RE.test(id) || !existsSync(this.jsonPath(id))) throw notFound;
    const env = this.load(id);
    const h = tokenHash(secret);
    const signer = env.signers.find((s) => safeEqualHex(s.tokenHash, h));
    if (!signer) throw notFound;
    return { env, signer };
  }

  count(): number {
    return readdirSync(this.dir).filter((f) => f.endsWith(".json")).length;
  }

  private jsonPath = (id: string) => join(this.dir, `${id}.json`);
  private pdfPath = (id: string) => join(this.dir, `${id}.pdf`);
  private load = (id: string) => JSON.parse(readFileSync(this.jsonPath(id), "utf8")) as StoredEnvelope;
  private save = (env: StoredEnvelope) => writeFileSync(this.jsonPath(env.id), JSON.stringify(env, null, 2));
}

function validateSigners(signers: unknown): SignerInput[] {
  if (!Array.isArray(signers) || signers.length < 1 || signers.length > MAX_SIGNERS) {
    throw new EnvelopeError(400, `Indica entre 1 y ${MAX_SIGNERS} firmantes`);
  }
  const out = signers.map((s) => {
    const name = typeof s?.name === "string" ? s.name.trim().replace(/\s+/g, " ") : "";
    const email = typeof s?.email === "string" ? s.email.trim().toLowerCase() : "";
    if (name.length < 2 || name.length > 100) throw new EnvelopeError(400, "Cada firmante necesita un nombre (2-100 caracteres)");
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) throw new EnvelopeError(400, `Email no válido: ${email || "(vacío)"}`);
    return { name, email };
  });
  if (new Set(out.map((s) => s.email)).size !== out.length) throw new EnvelopeError(400, "Hay emails repetidos");
  return out;
}

/* ===================== Verificación del recibo conjunto ===================== */

export type EnvelopeVerifyFailure =
  | "recibo_mal_formado"
  | "clave_desconocida"
  | "firma_invalida"
  | "documento_modificado"
  | "atestacion_invalida";

export type EnvelopeVerifyResult =
  | {
      valid: true;
      type: "envelope";
      envelopeId: string;
      fileName: string;
      completedAt: string;
      signers: { name: string; email: string; signedAt: string; timestamp: TimestampCheck | null }[];
      timestamp: TimestampCheck | null;
    }
  | { valid: false; type: "envelope"; reason: EnvelopeVerifyFailure; signer?: string };

/**
 * Comprueba el recibo conjunto contra el PDF: la firma del sobre, cada atestación
 * (firma, que corresponda a este sobre y documento, y que esté en el sobre) y los sellos.
 */
export async function verifyEnvelope(
  keys: KeyStore,
  pdf: Buffer,
  receipt: unknown,
  timestamps?: TimestampService,
): Promise<EnvelopeVerifyResult> {
  const bad = (reason: EnvelopeVerifyFailure, signer?: string): EnvelopeVerifyResult => ({ valid: false, type: "envelope", reason, signer });
  const r = receipt as EnvelopeReceipt;
  if (
    !r || r.type !== "envelope" || r.v !== 1 || typeof r.signature !== "string" || typeof r.kid !== "string" ||
    !Array.isArray(r.signers) || !Array.isArray(r.attestations) || !Array.isArray(r.attestationsDetail) ||
    r.signers.length !== r.attestations.length || r.attestationsDetail.length !== r.signers.length
  ) {
    return bad("recibo_mal_formado");
  }

  // 1) Firma del sobre (solo los campos conocidos).
  const payload: EnvelopePayload = {
    type: "envelope", v: 1, envelopeId: r.envelopeId, documentHash: r.documentHash, fileName: r.fileName,
    size: r.size, createdAt: r.createdAt, completedAt: r.completedAt, signers: r.signers, attestations: r.attestations, kid: r.kid,
  };
  const pub = keys.getPublic(r.kid);
  if (!pub) return bad("clave_desconocida");
  let ok = false;
  try {
    ok = verify(null, Buffer.from(canonicalize(payload)), pub, Buffer.from(r.signature, "base64"));
  } catch {
    return bad("recibo_mal_formado");
  }
  if (!ok) return bad("firma_invalida");

  // 2) El PDF es exactamente el del sobre.
  if (sha256Hex(pdf) !== r.documentHash || pdf.length !== r.size) return bad("documento_modificado");

  // 3) Cada atestación: firmada, de este sobre y documento, de ese firmante, y la misma que fijó el sobre.
  const signers = [];
  for (let i = 0; i < r.signers.length; i++) {
    const a = r.attestationsDetail[i]!;
    const s = r.signers[i]!;
    const ap: AttestationPayload = {
      type: "attestation", v: 1, envelopeId: a.envelopeId, documentHash: a.documentHash, signer: a.signer,
      typedName: a.typedName, consent: a.consent, signedAt: a.signedAt, kid: a.kid,
    };
    const apub = keys.getPublic(a.kid);
    let aok = false;
    try {
      aok = !!apub && verify(null, Buffer.from(canonicalize(ap)), apub, Buffer.from(a.signature, "base64"));
    } catch {
      aok = false;
    }
    if (
      !aok || a.signature !== r.attestations[i] || a.envelopeId !== r.envelopeId || a.documentHash !== r.documentHash ||
      a.signer?.id !== s.id || a.signer?.email !== s.email
    ) {
      return bad("atestacion_invalida", s?.name);
    }
    const ts = a.timestamp && timestamps ? await timestamps.verify(a.timestamp.token, a.signature) : null;
    signers.push({ name: s.name, email: s.email, signedAt: a.signedAt, timestamp: ts });
  }

  const ts = r.timestamp && timestamps ? await timestamps.verify(r.timestamp.token, r.signature) : null;
  return { valid: true, type: "envelope", envelopeId: r.envelopeId, fileName: r.fileName, completedAt: r.completedAt, signers, timestamp: ts };
}
