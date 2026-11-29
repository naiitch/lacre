import { existsSync } from "node:fs";
import { createExtractor } from "./analysis.js";
import { AuditLog } from "./audit.js";
import { AutoAnchor, autoAnchorConfig } from "./auto-anchor.js";
import { EnvelopeStore } from "./envelopes.js";
import { KeyStore } from "./keystore.js";
import { createMailer } from "./mail.js";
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
// Anclaje automático del registro (cada hora, cada 20 eventos y al cerrar un sobre).
const autoAnchor = new AutoAnchor(audit, timestamps, autoAnchorConfig());
autoAnchor.start();

// Correo: SMTP si hay SMTP_HOST; si no, los mensajes se guardan como .eml en outbox/.
const mailer = createMailer();
const port = Number(process.env.PORT ?? 3000);
const appUrl = process.env.APP_URL ?? `http://localhost:${port}`;

const app = buildServer(keys, { logger: true, extractor, timestamps, audit, envelopes, autoAnchor, mailer, appUrl });
await app.listen({ port, host: "127.0.0.1" });
app.log.info(`Clave activa: ${kid}`);
app.log.info(mailer.mode === "smtp" ? `Correo: SMTP ${process.env.SMTP_HOST}` : "Correo: modo bandeja local (outbox/), no se envía nada");

// Al arrancar, contrastamos el registro con las pruebas externas: si falta el final, se avisa.
const proofs = autoAnchor.checkProofs();
if (!autoAnchor.config.proofsDir) {
  app.log.warn("AUDIT_ANCHOR_DIR no está configurado: las pruebas de anclaje no se copian fuera del servidor.");
} else if (proofs && proofs.problems.length) {
  app.log.error({ proofs }, "¡Las pruebas de anclaje externas no cuadran con el registro de auditoría!");
}
