/**
 * Sellado de tiempo RFC 3161.
 *
 * Qué se sella: el SHA-256 de la firma Ed25519 del recibo (como CAdES-T). Así una
 * autoridad externa (TSA) da fe de que la firma ya existía en ese instante y la
 * fecha deja de depender del reloj de nuestro servidor. A la TSA solo le llega un
 * hash: ni el documento ni su huella salen del equipo.
 *
 * El sello va fuera de lo firmado (se obtiene después de firmar). No se puede
 * falsificar: debe cuadrar con la firma y estar firmado por la TSA. Como mucho se
 * puede quitar, y entonces el recibo queda "sin sello".
 */
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as asn1js from "asn1js";
import * as pkijs from "pkijs";

pkijs.setEngine("node", new pkijs.CryptoEngine({ name: "node", crypto: webcrypto as unknown as Crypto }));

const SHA256_OID = "2.16.840.1.101.3.4.2.1";
const TST_INFO_OID = "1.2.840.113549.1.9.16.1.4";

export interface Timestamp {
  tsa: string; // URL de la autoridad
  genTime: string; // ISO 8601, según la TSA
  token: string; // TimeStampToken (CMS SignedData) en DER base64
}

export type TimestampCheck =
  | { valid: true; genTime: string; trusted: boolean; tsaName: string }
  | { valid: false; reason: "sello_mal_formado" | "sello_no_corresponde" | "firma_tsa_invalida" };

const toArrayBuffer = (b: Buffer) => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

/** Huella que se envía a la TSA: SHA-256 de los bytes de la firma. */
export function imprintFor(signatureB64: string): Buffer {
  return createHash("sha256").update(Buffer.from(signatureB64, "base64")).digest();
}

/** Raíces de confianza (PEM) para validar la cadena del certificado de la TSA. */
export function loadTrustedRoots(dir: string): pkijs.Certificate[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".pem"))
    .flatMap((f) => {
      const pem = readFileSync(join(dir, f), "utf8");
      return [...pem.matchAll(/-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/g)].map((m) =>
        pkijs.Certificate.fromBER(toArrayBuffer(Buffer.from(m[1]!.replace(/\s+/g, ""), "base64"))),
      );
    });
}

export class TimestampClient {
  constructor(
    private readonly urls: string[],
    private readonly roots: pkijs.Certificate[],
    private readonly fetchImpl: typeof fetch = fetch,
    private readonly timeoutMs = 15_000,
  ) {}

  /** Pide un sello a la primera TSA que responda. Devuelve undefined si ninguna lo concede. */
  async stamp(signatureB64: string): Promise<Timestamp | undefined> {
    const digest = imprintFor(signatureB64);
    const nonce = randomBytes(8);
    const req = new pkijs.TimeStampReq({
      version: 1,
      messageImprint: new pkijs.MessageImprint({
        hashAlgorithm: new pkijs.AlgorithmIdentifier({ algorithmId: SHA256_OID }),
        hashedMessage: new asn1js.OctetString({ valueHex: toArrayBuffer(digest) }),
      }),
      nonce: new asn1js.Integer({ valueHex: toArrayBuffer(Buffer.concat([Buffer.from([0x01]), nonce])) }),
      certReq: true, // que incluya su certificado, para poder verificar sin conexión
    });
    const body = Buffer.from(req.toSchema().toBER());

    for (const url of this.urls) {
      try {
        const res = await this.fetchImpl(url, {
          method: "POST",
          headers: { "content-type": "application/timestamp-query" },
          body,
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) continue;
        const resp = pkijs.TimeStampResp.fromBER(await res.arrayBuffer());
        if (resp.status.status !== pkijs.PKIStatus.granted || !resp.timeStampToken) continue;

        const tokenDer = Buffer.from(resp.timeStampToken.toSchema().toBER());
        const token = tokenDer.toString("base64");
        const check = await this.verify(token, signatureB64);
        // Rechazamos sellos que no cuadran o con un nonce distinto (posible respuesta reutilizada).
        if (!check.valid || !nonceMatches(tokenDer, nonce)) continue;
        return { tsa: url, genTime: check.genTime, token };
      } catch {
        // TSA caída o respuesta ilegible: probamos la siguiente.
      }
    }
    return undefined;
  }

  /** Comprueba que el sello corresponde a esta firma y que lo firmó la TSA. */
  async verify(tokenB64: string, signatureB64: string): Promise<TimestampCheck> {
    let signed: pkijs.SignedData;
    let tst: pkijs.TSTInfo;
    try {
      const ci = pkijs.ContentInfo.fromBER(toArrayBuffer(Buffer.from(tokenB64, "base64")));
      signed = new pkijs.SignedData({ schema: ci.content });
      if (signed.encapContentInfo.eContentType !== TST_INFO_OID || !signed.encapContentInfo.eContent) throw new Error();
      tst = pkijs.TSTInfo.fromBER(signed.encapContentInfo.eContent.getValue());
    } catch {
      return { valid: false, reason: "sello_mal_formado" };
    }

    const imprint = Buffer.from(tst.messageImprint.hashedMessage.getValue());
    if (tst.messageImprint.hashAlgorithm.algorithmId !== SHA256_OID || !imprint.equals(imprintFor(signatureB64))) {
      return { valid: false, reason: "sello_no_corresponde" };
    }

    // 1) Firma CMS de la TSA sobre el TSTInfo (con el certificado incluido en el sello).
    //    pkijs, para sellos de tiempo, recibe en `data` lo que se selló y comprueba también la huella.
    const data = toArrayBuffer(Buffer.from(signatureB64, "base64"));
    let sigOk = false;
    try {
      sigOk = await signed.verify({ signer: 0, checkChain: false, data });
    } catch {
      sigOk = false;
    }
    if (!sigOk) return { valid: false, reason: "firma_tsa_invalida" };

    // 2) Cadena del certificado de la TSA hasta una raíz de confianza, en la fecha del sello.
    const signer = signerCert(signed);
    const trusted = signer ? await chainsToRoot(signer, signed, this.roots, tst.genTime) : false;

    return { valid: true, genTime: tst.genTime.toISOString(), trusted, tsaName: commonName(signer) };
  }
}

function signerCert(signed: pkijs.SignedData): pkijs.Certificate | undefined {
  const sid = signed.signerInfos[0]?.sid;
  return signed.certificates?.find(
    (c): c is pkijs.Certificate =>
      c instanceof pkijs.Certificate &&
      sid instanceof pkijs.IssuerAndSerialNumber &&
      c.serialNumber.isEqual(sid.serialNumber) &&
      c.issuer.isEqual(sid.issuer),
  );
}

function commonName(cert?: pkijs.Certificate): string {
  const cn = cert?.subject.typesAndValues.find((t) => t.type === "2.5.4.3");
  return cn ? String(cn.value.valueBlock.value) : "TSA desconocida";
}

/**
 * Valida la cadena con los certificados intermedios del sello y nuestras raíces.
 * Se descartan del sello las copias de las raíces (p. ej. la versión con firma
 * cruzada de DigiCert Trusted Root G4), que si no despistan al buscador de rutas.
 */
async function chainsToRoot(
  signer: pkijs.Certificate,
  signed: pkijs.SignedData,
  roots: pkijs.Certificate[],
  at: Date,
): Promise<boolean> {
  if (!roots.length) return false;
  const intermediates = (signed.certificates ?? []).filter(
    (c): c is pkijs.Certificate =>
      c instanceof pkijs.Certificate && c !== signer && !roots.some((r) => r.subject.isEqual(c.subject)),
  );
  try {
    const engine = new pkijs.CertificateChainValidationEngine({
      trustedCerts: roots,
      certs: [signer, ...intermediates],
      checkDate: at,
    });
    const result = await engine.verify();
    return result.result === true;
  } catch {
    return false;
  }
}

function nonceMatches(tokenDer: Buffer, nonce: Buffer): boolean {
  try {
    const ci = pkijs.ContentInfo.fromBER(toArrayBuffer(tokenDer));
    const signed = new pkijs.SignedData({ schema: ci.content });
    const tst = pkijs.TSTInfo.fromBER(signed.encapContentInfo.eContent!.getValue());
    if (!tst.nonce) return false;
    const got = Buffer.from(tst.nonce.valueBlock.valueHexView);
    return got.subarray(got.length - nonce.length).equals(nonce);
  } catch {
    return false;
  }
}

/** Lo que el servidor necesita del sellado (permite sustituirlo en tests). */
export interface TimestampService {
  stamp(signatureB64: string): Promise<Timestamp | undefined>;
  verify(tokenB64: string, signatureB64: string): Promise<TimestampCheck>;
}

/**
 * TSA_URLS separadas por comas. DigiCert primero (cadena hasta una raíz incluida en
 * tsa-roots/), FreeTSA de respaldo. TSA_URLS=off desactiva el sellado al firmar, pero
 * los sellos existentes se siguen verificando (no hace falta conexión para eso).
 */
export function createTimestampClient(env: NodeJS.ProcessEnv = process.env): TimestampClient {
  const urls = env.TSA_URLS === "off"
    ? []
    : (env.TSA_URLS ?? "http://timestamp.digicert.com,https://freetsa.org/tsr").split(",").map((u) => u.trim()).filter(Boolean);
  return new TimestampClient(urls, loadTrustedRoots(env.TSA_ROOTS_DIR ?? "tsa-roots"));
}
