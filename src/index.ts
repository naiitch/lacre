import { ClaudeExtractor } from "./extraction.js";
import { KeyStore } from "./keystore.js";
import { buildServer } from "./server.js";

const passphrase = process.env.SIGNING_KEY_PASSPHRASE;
if (!passphrase) {
  console.error("Falta SIGNING_KEY_PASSPHRASE (mínimo 16 caracteres).");
  process.exit(1);
}

const keys = new KeyStore(process.env.KEYS_DIR ?? "keys", passphrase);
const kid = keys.init();

// La extracción con IA es opcional: sin ANTHROPIC_API_KEY, /analyze responde 503 y el resto funciona.
const extractor = process.env.ANTHROPIC_API_KEY ? new ClaudeExtractor() : undefined;
const app = buildServer(keys, { logger: true, extractor });
const port = Number(process.env.PORT ?? 3000);
await app.listen({ port, host: "127.0.0.1" });
app.log.info(`Clave activa: ${kid}`);
