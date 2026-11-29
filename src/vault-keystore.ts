/**
 * Claves en HashiCorp Vault (motor Transit). La clave privada Ed25519 se genera
 * DENTRO de Vault y nunca sale: Sello envía los bytes y Vault devuelve la firma.
 *
 * - Cada versión de la clave de Transit es un kid distinto (SHA-256 de su pública).
 * - Rotar = `vault write -f transit/keys/<nombre>/rotate`; las versiones antiguas
 *   siguen existiendo, así que los recibos viejos se siguen verificando.
 * - Las públicas se guardan además en `publicDir` (archivo permanente) para poder
 *   verificar aunque Vault no esté disponible.
 * - Recomendado en Vault: `exportable=false`, `deletion_allowed=false` y una
 *   política que solo permita `transit/sign/<nombre>` y leer `transit/keys/<nombre>`.
 */
import { createPublicKey, verify, type KeyObject } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { KeyStore, type KeyProvider } from "./keystore.js";

export interface VaultConfig {
  addr: string; // p. ej. http://127.0.0.1:8200
  token: string;
  mount?: string; // transit
  keyName?: string; // sello
  namespace?: string; // Vault Enterprise / HCP
}

interface TransitKey {
  type: string;
  latest_version: number;
  keys: Record<string, { public_key?: string }>;
}

export class VaultError extends Error {}

export class VaultKeyStore implements KeyProvider {
  private versions = new Map<string, number>(); // kid -> versión
  private publics = new Map<string, KeyObject>();
  private active?: { kid: string; version: number };
  private readonly mount: string;
  private readonly keyName: string;

  constructor(
    private readonly cfg: VaultConfig,
    private readonly publicDir: string,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.mount = cfg.mount ?? "transit";
    this.keyName = cfg.keyName ?? "sello";
    if (!/^[\w-]+$/.test(this.mount) || !/^[\w-]+$/.test(this.keyName)) throw new VaultError("Nombre de montaje o clave no válido");
    mkdirSync(publicDir, { recursive: true });
  }

  /** Crea la clave si no existe (Ed25519, no exportable) y carga todas sus versiones. */
  async init(): Promise<string> {
    let key = await this.readKey();
    if (!key) {
      await this.call("POST", `/v1/${this.mount}/keys/${this.keyName}`, { type: "ed25519", exportable: false });
      key = await this.readKey();
    }
    if (!key) throw new VaultError("No se pudo crear la clave en Vault");
    if (key.type !== "ed25519") throw new VaultError(`La clave de Vault es ${key.type}; se necesita ed25519`);
    this.load(key);
    return this.activeKid;
  }

  /** Rota la clave en Vault (nueva versión activa) y recarga. */
  async rotate(): Promise<string> {
    await this.call("POST", `/v1/${this.mount}/keys/${this.keyName}/rotate`, {});
    const key = await this.readKey();
    if (!key) throw new VaultError("La clave ha desaparecido de Vault");
    this.load(key);
    return this.activeKid;
  }

  get activeKid(): string {
    if (!this.active) throw new VaultError("VaultKeyStore no inicializado");
    return this.active.kid;
  }

  async sign(kid: string, data: Buffer): Promise<Buffer> {
    const version = this.versions.get(kid);
    if (version === undefined) throw new VaultError(`Clave desconocida en Vault: ${kid}`);
    const res = await this.call<{ signature: string; key_version?: number }>(
      "POST",
      `/v1/${this.mount}/sign/${this.keyName}`,
      { input: data.toString("base64"), key_version: version },
    );
    // Formato: vault:v<versión>:<base64>
    const m = /^vault:v(\d+):(.+)$/.exec(res.signature);
    if (!m || Number(m[1]) !== version) throw new VaultError("Respuesta de firma inesperada de Vault");
    const sig = Buffer.from(m[2]!, "base64");
    // Defensa en profundidad: comprobamos la firma con la pública antes de usarla.
    if (!verify(null, data, this.publics.get(kid)!, sig)) throw new VaultError("Vault devolvió una firma que no verifica");
    return sig;
  }

  getPublic(kid: string): KeyObject | undefined {
    if (!/^[0-9a-f]{32}$/.test(kid)) return undefined;
    const cached = this.publics.get(kid);
    if (cached) return cached;
    const path = join(this.publicDir, `${kid}.pem`);
    return existsSync(path) ? createPublicKey(readFileSync(path, "utf8")) : undefined;
  }

  listPublic() {
    return readdirSync(this.publicDir)
      .filter((f) => f.endsWith(".pem"))
      .map((f) => ({ kid: f.slice(0, -4), alg: "Ed25519" as const, publicKeyPem: readFileSync(join(this.publicDir, f), "utf8") }));
  }

  private load(key: TransitKey) {
    for (const [v, k] of Object.entries(key.keys)) {
      if (!k.public_key) continue;
      // Transit devuelve la pública Ed25519 en bruto (32 bytes, base64).
      const raw = Buffer.from(k.public_key, "base64");
      const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
      const pub = createPublicKey({ key: spki, format: "der", type: "spki" });
      const kid = KeyStore.kidOf(pub);
      this.versions.set(kid, Number(v));
      this.publics.set(kid, pub);
      const path = join(this.publicDir, `${kid}.pem`);
      if (!existsSync(path)) writeFileSync(path, pub.export({ type: "spki", format: "pem" }));
      if (Number(v) === key.latest_version) this.active = { kid, version: Number(v) };
    }
    if (!this.active) throw new VaultError("La clave de Vault no tiene versión activa con clave pública");
  }

  private async readKey(): Promise<TransitKey | undefined> {
    try {
      return await this.call<TransitKey>("GET", `/v1/${this.mount}/keys/${this.keyName}`);
    } catch (e) {
      if (e instanceof VaultError && /404/.test(e.message)) return undefined;
      throw e;
    }
  }

  private async call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.cfg.addr.replace(/\/+$/, "")}${path}`, {
      method,
      headers: {
        "X-Vault-Token": this.cfg.token,
        ...(this.cfg.namespace ? { "X-Vault-Namespace": this.cfg.namespace } : {}),
        ...(body ? { "content-type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const text = await res.text();
    // Nunca incluimos el token en los errores.
    if (!res.ok) throw new VaultError(`Vault ${res.status} en ${method} ${path}: ${text.slice(0, 200)}`);
    return (text ? (JSON.parse(text) as { data: T }).data : undefined) as T;
  }
}
