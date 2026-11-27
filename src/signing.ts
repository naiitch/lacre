import { createHash, sign, verify } from "node:crypto";
import { canonicalize } from "./canonical.js";
import type { KeyStore } from "./keystore.js";

export const RECEIPT_VERSION = 1;

/** Lo que se firma. Todo lo que afecta a la prueba va aquí dentro. */
export interface ReceiptPayload {
  v: number;
  alg: "Ed25519";
  kid: string;
  hashAlg: "SHA-256";
  documentHash: string; // hex de los bytes EXACTOS del archivo
  fileName: string;
  size: number;
  signedAt: string; // ISO 8601 (fase 2: sustituir por sello RFC 3161)
}

export interface Receipt extends ReceiptPayload {
  signature: string; // base64 de Ed25519(canonical(payload))
}

export type VerifyResult =
  | { valid: true; kid: string; signedAt: string; fileName: string }
  | { valid: false; reason: VerifyFailure };

export type VerifyFailure =
  | "recibo_mal_formado"
  | "version_no_soportada"
  | "clave_desconocida"
  | "documento_modificado"
  | "firma_invalida";

export function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

export function signDocument(
  keys: KeyStore,
  file: Buffer,
  fileName: string,
  now: Date = new Date(),
): Receipt {
  const { kid, privateKey } = keys.getActive();
  const payload: ReceiptPayload = {
    v: RECEIPT_VERSION,
    alg: "Ed25519",
    kid,
    hashAlg: "SHA-256",
    documentHash: sha256Hex(file),
    fileName,
    size: file.length,
    signedAt: now.toISOString(),
  };
  // Ed25519 en Node: algoritmo null (el hash va integrado en el esquema).
  const signature = sign(null, Buffer.from(canonicalize(payload)), privateKey).toString("base64");
  return { ...payload, signature };
}

export function verifyDocument(keys: KeyStore, file: Buffer, receipt: unknown): VerifyResult {
  const parsed = parseReceipt(receipt);
  if (!parsed) return { valid: false, reason: "recibo_mal_formado" };
  if (parsed.v !== RECEIPT_VERSION) return { valid: false, reason: "version_no_soportada" };

  const publicKey = keys.getPublic(parsed.kid);
  if (!publicKey) return { valid: false, reason: "clave_desconocida" };

  // 1) La firma cubre el recibo: si alguien edita hash, fecha o nombre, falla aquí.
  const { signature, ...payload } = parsed;
  const sigOk = verify(null, Buffer.from(canonicalize(payload)), publicKey, Buffer.from(signature, "base64"));
  if (!sigOk) return { valid: false, reason: "firma_invalida" };

  // 2) El archivo presentado debe ser exactamente el firmado.
  if (sha256Hex(file) !== parsed.documentHash || file.length !== parsed.size) {
    return { valid: false, reason: "documento_modificado" };
  }
  return { valid: true, kid: parsed.kid, signedAt: parsed.signedAt, fileName: parsed.fileName };
}

function parseReceipt(r: unknown): Receipt | undefined {
  if (typeof r !== "object" || r === null) return undefined;
  const o = r as Record<string, unknown>;
  const str = (k: string) => typeof o[k] === "string";
  if (
    typeof o.v !== "number" ||
    o.alg !== "Ed25519" ||
    o.hashAlg !== "SHA-256" ||
    !str("kid") ||
    !str("fileName") ||
    !str("signedAt") ||
    !str("signature") ||
    typeof o.documentHash !== "string" ||
    !/^[0-9a-f]{64}$/.test(o.documentHash) ||
    typeof o.size !== "number"
  ) {
    return undefined;
  }
  // Solo los campos conocidos: un campo extra no debe colarse en lo verificado.
  return {
    v: o.v,
    alg: "Ed25519",
    kid: o.kid as string,
    hashAlg: "SHA-256",
    documentHash: o.documentHash,
    fileName: o.fileName as string,
    size: o.size,
    signedAt: o.signedAt as string,
    signature: o.signature as string,
  };
}
