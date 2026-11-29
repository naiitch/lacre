import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as cryptoSign,
  type KeyObject,
} from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Lo que el resto de Sello necesita de las claves. Nadie ve la clave privada:
 * se pide "firma esto con la clave X" y se recibe la firma.
 *  - KeyStore: clave en disco, cifrada con passphrase (desarrollo).
 *  - VaultKeyStore: clave dentro de HashiCorp Vault (Transit); nunca sale de allí.
 */
export interface KeyProvider {
  /** kid de la clave activa: va dentro de lo firmado, así que se conoce antes de firmar. */
  readonly activeKid: string;
  /** Firma Ed25519 de `data` con la clave `kid` (debe ser la activa). */
  sign(kid: string, data: Buffer): Promise<Buffer>;
  /** Clave pública para verificar; las antiguas se conservan para siempre. */
  getPublic(kid: string): KeyObject | undefined;
  listPublic(): { kid: string; alg: "Ed25519"; publicKeyPem: string }[];
}

/**
 * Almacén local: una clave Ed25519 activa (privada cifrada con passphrase) y un
 * archivo permanente de claves públicas por `kid`.
 * Las públicas NUNCA se borran: sin ellas los recibos antiguos no se verifican.
 */
export class KeyStore implements KeyProvider {
  private readonly dir: string;
  private readonly passphrase: string;
  private active?: { kid: string; privateKey: KeyObject };

  constructor(dir: string, passphrase: string) {
    if (passphrase.length < 16) {
      throw new Error("SIGNING_KEY_PASSPHRASE debe tener al menos 16 caracteres");
    }
    this.dir = dir;
    this.passphrase = passphrase;
    mkdirSync(join(dir, "public"), { recursive: true });
  }

  /** Carga la clave activa o crea una si no existe. */
  init(): string {
    const activePath = join(this.dir, "active.json");
    if (!existsSync(activePath)) return this.rotate();
    const { kid } = JSON.parse(readFileSync(activePath, "utf8")) as { kid: string };
    const pem = readFileSync(join(this.dir, `${kid}.key.pem`), "utf8");
    this.active = { kid, privateKey: createPrivateKey({ key: pem, passphrase: this.passphrase }) };
    return kid;
  }

  /** Genera una clave nueva y la activa. La pública anterior se conserva. */
  rotate(): string {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const kid = KeyStore.kidOf(publicKey);
    const privPem = privateKey.export({
      type: "pkcs8",
      format: "pem",
      cipher: "aes-256-cbc",
      passphrase: this.passphrase,
    });
    writeFileSync(join(this.dir, `${kid}.key.pem`), privPem, { mode: 0o600 });
    writeFileSync(join(this.dir, "public", `${kid}.pem`), publicKey.export({ type: "spki", format: "pem" }));
    writeFileSync(join(this.dir, "active.json"), JSON.stringify({ kid }));
    this.active = { kid, privateKey };
    return kid;
  }

  get activeKid(): string {
    if (!this.active) throw new Error("KeyStore no inicializado");
    return this.active.kid;
  }

  async sign(kid: string, data: Buffer): Promise<Buffer> {
    if (!this.active) throw new Error("KeyStore no inicializado");
    if (kid !== this.active.kid) throw new Error(`La clave ${kid} no es la activa`);
    return cryptoSign(null, data, this.active.privateKey);
  }

  getPublic(kid: string): KeyObject | undefined {
    if (!/^[0-9a-f]{32}$/.test(kid)) return undefined; // evita path traversal
    const path = join(this.dir, "public", `${kid}.pem`);
    return existsSync(path) ? createPublicKey(readFileSync(path, "utf8")) : undefined;
  }

  listPublic(): { kid: string; alg: "Ed25519"; publicKeyPem: string }[] {
    return readdirSync(join(this.dir, "public"))
      .filter((f) => f.endsWith(".pem"))
      .map((f) => ({
        kid: f.slice(0, -4),
        alg: "Ed25519" as const,
        publicKeyPem: readFileSync(join(this.dir, "public", f), "utf8"),
      }));
  }

  /** kid = primeros 16 bytes del SHA-256 de la clave pública (DER). */
  static kidOf(publicKey: KeyObject): string {
    const der = publicKey.export({ type: "spki", format: "der" });
    return createHash("sha256").update(der).digest("hex").slice(0, 32);
  }
}
