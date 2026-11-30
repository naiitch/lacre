import { existsSync } from "node:fs";
import { defaultAiSettings } from "./analysis.js";
import { NotificationStore } from "./notifications.js";
import { ReceiptStore } from "./receipts.js";
import { SettingsStore } from "./settings.js";
import { TemplateStore } from "./templates.js";
import { AuditLog } from "./audit.js";
import { AutoAnchor, autoAnchorConfig } from "./auto-anchor.js";
import { EnvelopeStore } from "./envelopes.js";
import { join } from "node:path";
import { KeyStore, type KeyProvider } from "./keystore.js";
import { VaultKeyStore } from "./vault-keystore.js";
import { createMailer } from "./mail.js";
import { DocumentTextReader, ocrConfig } from "./ocr.js";
import { buildServer } from "./server.js";
import { createTimestampClient } from "./timestamp.js";

if (existsSync(".env")) process.loadEnvFile(".env");

// Claves: en Vault si hay VAULT_ADDR (la privada nunca sale de allí); si no, en disco cifradas.
let keys: KeyProvider;
let kid: string;
if (process.env.VAULT_ADDR) {
  if (!process.env.VAULT_TOKEN) {
    console.error("Falta VAULT_TOKEN.");
    process.exit(1);
  }
  const vault = new VaultKeyStore(
    { addr: process.env.VAULT_ADDR, token: process.env.VAULT_TOKEN, mount: process.env.VAULT_TRANSIT_MOUNT, keyName: process.env.VAULT_KEY_NAME, namespace: process.env.VAULT_NAMESPACE },
    join(process.env.KEYS_DIR ?? "keys", "public"),
  );
  kid = await vault.init();
  keys = vault;
} else {
  const passphrase = process.env.SIGNING_KEY_PASSPHRASE;
  if (!passphrase) {
    console.error("Falta SIGNING_KEY_PASSPHRASE (mínimo 16 caracteres) o VAULT_ADDR.");
    process.exit(1);
  }
  const local = new KeyStore(process.env.KEYS_DIR ?? "keys", passphrase);
  kid = local.init();
  keys = local;
}

// Texto de los documentos, con OCR local para los escaneados.
const textReader = new DocumentTextReader(ocrConfig());
// Ajustes de la interfaz (motor de IA, email propio). Primera vez: lo que diga .env.
const settings = new SettingsStore(process.env.SETTINGS_FILE ?? "settings.json", { ai: defaultAiSettings(), myEmail: "" });
const receipts = new ReceiptStore(process.env.RECEIPTS_DIR ?? "receipts");
const notifications = new NotificationStore(process.env.NOTIFICATIONS_FILE ?? "notifications.json");
const templates = new TemplateStore("templates/base", process.env.USER_TEMPLATES_DIR ?? "templates/user");
// Sellado de tiempo RFC 3161 (DigiCert y FreeTSA por defecto; TSA_URLS=off lo desactiva).
const timestamps = createTimestampClient();
// Registro de auditoría encadenado y firmado (solo hashes y metadatos, nunca contenido).
const audit = new AuditLog(process.env.AUDIT_LOG ?? "audit/audit.log", keys);
await audit.append("service_start", { kid, keys: process.env.VAULT_ADDR ? "vault" : "local", ai: settings.get().ai.model });
// Sobres para varios firmantes (PDF + estado; los tokens solo se guardan como hash).
const envelopes = new EnvelopeStore(process.env.ENVELOPES_DIR ?? "envelopes", keys, timestamps);
// Anclaje automático del registro (cada hora, cada 20 eventos y al cerrar un sobre).
const autoAnchor = new AutoAnchor(audit, timestamps, autoAnchorConfig());
autoAnchor.start();

// Correo: SMTP si hay SMTP_HOST; si no, los mensajes se guardan como .eml en outbox/.
const mailer = createMailer();
const port = Number(process.env.PORT ?? 3000);
const appUrl = process.env.APP_URL ?? `http://localhost:${port}`;

const app = buildServer(keys, {
  logger: true, timestamps, audit, envelopes, autoAnchor, mailer, appUrl, textReader,
  settings, receipts, notifications, templates,
});
// Por defecto solo este equipo; HOST=0.0.0.0 la abre a la red local (p. ej. para probar desde el móvil).
await app.listen({ port, host: process.env.HOST ?? "127.0.0.1" });
app.log.info(`Clave activa: ${kid} (${process.env.VAULT_ADDR ? `Vault ${process.env.VAULT_ADDR}` : "local, cifrada en disco"})`);
app.log.info(mailer.mode === "smtp" ? `Correo: SMTP ${process.env.SMTP_HOST}` : "Correo: modo bandeja local (outbox/), no se envía nada");

// Al arrancar, contrastamos el registro con las pruebas externas: si falta el final, se avisa.
const proofs = autoAnchor.checkProofs();
if (!autoAnchor.config.proofsDir) {
  app.log.warn("AUDIT_ANCHOR_DIR no está configurado: las pruebas de anclaje no se copian fuera del servidor.");
} else if (proofs && proofs.problems.length) {
  app.log.error({ proofs }, "¡Las pruebas de anclaje externas no cuadran con el registro de auditoría!");
}
