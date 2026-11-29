import { existsSync } from "node:fs";
import { createExtractor } from "./analysis.js";
import { AuditLog } from "./audit.js";
import { EnvelopeStore } from "./envelopes.js";
import { KeyStore } from "./keystore.js";
import { buildServer } from "./server.js";
import { createTimestampClient } from "./timestamp.js";

if (existsSync(".env")) process.loadEnvFile(".env");

const passphrase = process.env.SIGNING_KEY_PASSPHRASE;
if (!passphrase) {
  console.error("Falta SIGNING_KEY_PASSPHRASE (mínimo 16 caracteres).");
  process.exit(1);
}

const keys = new KeyStore(process.env.KEYS_DIR ?? "keys", passphrase);
const kid = keys.init();

// Extracción con IA: Ollama local por defecto; EXTRACTOR=claude para usar la API de pago.
const extractor = createExtractor();
// Sellado de tiempo RFC 3161 (DigiCert y FreeTSA por defecto; TSA_URLS=off lo desactiva).
const timestamps = createTimestampClient();
// Registro de auditoría encadenado y firmado (solo hashes y metadatos, nunca contenido).
const audit = new AuditLog(process.env.AUDIT_LOG ?? "audit/audit.log", keys);
audit.append("service_start", { kid, ai: extractor?.info?.model ?? null });
// Sobres para varios firmantes (PDF + estado; los tokens solo se guardan como hash).
const envelopes = new EnvelopeStore(process.env.ENVELOPES_DIR ?? "envelopes", keys, timestamps);
const app = buildServer(keys, { logger: true, extractor, timestamps, audit, envelopes });
const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "127.0.0.1" });
app.log.info(`Clave activa: ${kid}`);
