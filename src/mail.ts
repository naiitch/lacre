/**
 * Envío de correos (invitaciones, recordatorios y aviso de documento completo).
 *
 * Modos:
 *  - SMTP real si hay SMTP_HOST (y SMTP_USER/SMTP_PASS si el servidor lo pide).
 *  - Bandeja local en otro caso: cada correo se guarda como .eml en OUTBOX_DIR
 *    (se abre con Outlook/Thunderbird). Útil para desarrollo: no sale nada.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import nodemailer, { type Transporter } from "nodemailer";

export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
  attachments?: { filename: string; content: string | Buffer; contentType: string }[];
}

export interface Mailer {
  readonly mode: "smtp" | "outbox";
  send(msg: MailMessage): Promise<void>;
}

export class NodeMailer implements Mailer {
  constructor(
    readonly mode: "smtp" | "outbox",
    private readonly transport: Transporter,
    private readonly from: string,
    private readonly outboxDir?: string,
  ) {
    if (outboxDir) mkdirSync(outboxDir, { recursive: true });
  }

  async send(msg: MailMessage): Promise<void> {
    const info = await this.transport.sendMail({
      from: this.from,
      to: msg.to,
      subject: oneLine(msg.subject),
      text: msg.text,
      html: msg.html,
      attachments: msg.attachments,
    });
    if (this.outboxDir) {
      // streamTransport con buffer: el mensaje completo en formato .eml
      const raw = (info as unknown as { message: Buffer }).message;
      const name = `${new Date().toISOString().replace(/[:.]/g, "-")}-${msg.to.replace(/[^a-z0-9@._-]/gi, "_")}.eml`;
      writeFileSync(join(this.outboxDir, name), raw);
    }
  }
}

/** Evita inyección de cabeceras: el asunto nunca lleva saltos de línea. */
const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").slice(0, 200);

export function createMailer(env: NodeJS.ProcessEnv = process.env): Mailer {
  const from = env.MAIL_FROM ?? "Sello <no-responder@sello.local>";
  if (env.SMTP_HOST) {
    const port = Number(env.SMTP_PORT ?? 587);
    const transport = nodemailer.createTransport({
      host: env.SMTP_HOST,
      port,
      secure: port === 465,
      requireTLS: port !== 465 && env.SMTP_INSECURE !== "true",
      auth: env.SMTP_USER ? { user: env.SMTP_USER, pass: env.SMTP_PASS ?? "" } : undefined,
    });
    return new NodeMailer("smtp", transport, from);
  }
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: "windows" });
  return new NodeMailer("outbox", transport, from, env.OUTBOX_DIR ?? "outbox");
}

/* ============================ Plantillas ============================ */

/** Escapa texto para HTML: nombres y mensajes vienen de usuarios. */
export const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function layout(title: string, body: string): string {
  return `<!doctype html><html lang="es"><body style="margin:0;padding:24px;background:#d6ecfa;font-family:'Segoe UI',Tahoma,Arial,sans-serif;color:#13222e">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center">
<table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border:1px solid #9cc6e4;border-radius:10px;overflow:hidden">
<tr><td style="padding:14px 20px;background:linear-gradient(180deg,#e8f4fd,#bcdcf3);border-bottom:1px solid #9cc6e4;font-size:16px;color:#0f3a66"><b>Sello</b> · ${esc(title)}</td></tr>
<tr><td style="padding:20px;font-size:14px;line-height:1.55">${body}</td></tr>
<tr><td style="padding:12px 20px;background:#f2f7fb;border-top:1px solid #dbe8f2;font-size:12px;color:#4d6170">Firma electrónica simple. Si no esperabas este correo, ignóralo.</td></tr>
</table></td></tr></table></body></html>`;
}

const button = (href: string, label: string) =>
  `<p style="margin:20px 0"><a href="${esc(href)}" style="display:inline-block;padding:10px 22px;border-radius:4px;border:1px solid #0b4a17;background:#23a33a;color:#ffffff;font-weight:600;text-decoration:none">${esc(label)}</a></p>`;

export interface InviteData {
  signerName: string;
  fileName: string;
  documentHash: string;
  link: string;
  others: string[];
  message?: string;
  reminder?: boolean;
}

export function inviteEmail(d: InviteData): Omit<MailMessage, "to"> {
  const subject = `${d.reminder ? "Recordatorio: " : ""}te piden firmar «${d.fileName}»`;
  const msg = d.message ? `\nMensaje:\n${d.message}\n` : "";
  const text = `Hola, ${d.signerName}:

${d.reminder ? "Todavía falta tu firma en" : "Te han pedido que firmes"} el documento «${d.fileName}».${msg}
Ábrelo y fírmalo aquí (enlace personal, no lo compartas):
${d.link}

Huella SHA-256 del documento: ${d.documentHash}
${d.others.length ? `También firman: ${d.others.join(", ")}.` : ""}
${d.reminder ? "\nEste enlace sustituye a los anteriores, que ya no funcionan.\n" : ""}`;
  const html = layout(d.reminder ? "Recordatorio de firma" : "Invitación de firma", `
<p>Hola, <b>${esc(d.signerName)}</b>:</p>
<p>${d.reminder ? "Todavía falta tu firma en" : "Te han pedido que firmes"} el documento <b>«${esc(d.fileName)}»</b>.</p>
${d.message ? `<blockquote style="margin:12px 0;padding:8px 12px;border-left:3px solid #9cc6e4;background:#f2f7fb;color:#34495a">${esc(d.message).replace(/\n/g, "<br>")}</blockquote>` : ""}
${button(d.link, "Revisar y firmar")}
<p style="font-size:12.5px;color:#4d6170">Es un enlace personal: no lo reenvíes.${d.reminder ? " Sustituye a los anteriores, que ya no funcionan." : ""}</p>
${d.others.length ? `<p style="font-size:13px">También firman: ${d.others.map(esc).join(", ")}.</p>` : ""}
<p style="font-size:11.5px;color:#4d6170;word-break:break-all">Huella SHA-256: <code>${esc(d.documentHash)}</code></p>`);
  return { subject, text, html };
}

export function completedEmail(d: { name: string; fileName: string; signers: string[]; receiptJson: string }): Omit<MailMessage, "to"> {
  const base = d.fileName.replace(/\.pdf$/i, "");
  return {
    subject: `«${d.fileName}» ya está firmado por todos`,
    text: `Hola, ${d.name}:

El documento «${d.fileName}» ya lo han firmado: ${d.signers.join(", ")}.
Adjuntamos el recibo conjunto. Guárdalo junto al PDF: con los dos, cualquiera puede comprobar en Sello que el documento no ha cambiado y quién lo firmó.`,
    html: layout("Documento completo", `
<p>Hola, <b>${esc(d.name)}</b>:</p>
<p>El documento <b>«${esc(d.fileName)}»</b> ya lo han firmado todas las personas:</p>
<ul>${d.signers.map((s) => `<li>✓ ${esc(s)}</li>`).join("")}</ul>
<p>Adjuntamos el <b>recibo conjunto</b>. Guárdalo junto al PDF: con los dos, cualquiera puede comprobar en Sello que el documento no ha cambiado y quién lo firmó.</p>`),
    attachments: [{ filename: `${base}.recibo-conjunto.json`, content: d.receiptJson, contentType: "application/json" }],
  };
}
