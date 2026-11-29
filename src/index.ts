import { existsSync } from "node:fs";
import { createExtractor } from "./analysis.js";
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
const app = buildServer(keys, { logger: true, extractor, timestamps });
const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "127.0.0.1" });
app.log.info(`Clave activa: ${kid}`);
