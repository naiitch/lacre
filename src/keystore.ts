import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
} from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Almacén de claves del MVP: una clave Ed25519 activa (privada cifrada con
 * passphrase) y un archivo permanente de claves públicas por `kid`.
 * Las públicas NUNCA se borran: sin ellas los recibos antiguos no se verifican.
 * En fase 2 la privada pasa a KMS/Vault y esta clase se sustituye por un adaptador.
 */
export class KeyStore {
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

  getActive(): { kid: string; privateKey: KeyObject } {
    if (!this.active) throw new Error("KeyStore no inicializado");
    return this.active;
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
