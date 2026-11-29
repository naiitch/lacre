import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AuditLog } from "../src/audit.js";
import { EnvelopeStore } from "../src/envelopes.js";
import { KeyStore } from "../src/keystore.js";
import { completedEmail, createMailer, inviteEmail, type MailMessage, type Mailer } from "../src/mail.js";
import { buildServer } from "../src/server.js";

let dir: string;
let keys: KeyStore;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "mail-"));
  keys = new KeyStore(join(dir, "keys"), "passphrase-de-prueba-larga");
  keys.init();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Buzón falso: guarda lo enviado; puede fallar para ciertas direcciones. */
function fakeMailer(failFor: string[] = []) {
  const sent: MailMessage[] = [];
  const mailer: Mailer = {
    mode: "outbox",
    send: async (m) => {
      if (failFor.includes(m.to)) throw new Error("buzón lleno");
      sent.push(m);
    },
  };
  return { mailer, sent };
}

const pdf = Buffer.from("%PDF-1.7\nContrato\n%%EOF");
const people = [
  { name: "Ana García", email: "ana@example.com" },
  { name: "Luis Pérez", email: "luis@example.com" },
];

async function multipart(fields: Record<string, string>) {
  const fd = new FormData();
  for (const [k, v] of Object.entries(fields)) fd.append(k, v);
  fd.append("file", new Blob([new Uint8Array(pdf)]), "contrato.pdf");
  const req = new Request("http://x", { method: "POST", body: fd });
  return { payload: Buffer.from(await req.arrayBuffer()), headers: { "content-type": req.headers.get("content-type")! } };
}

function app(mailer?: Mailer, audit?: AuditLog) {
  return buildServer(keys, { envelopes: new EnvelopeStore(join(dir, "env"), keys), mailer, audit, appUrl: "https://lacre.example.org/" });
}

describe("plantillas", () => {
  it("escapan el HTML de nombres y mensajes", async () => {
    const m = inviteEmail({
      signerName: '<img src=x onerror="alert(1)">',
      fileName: "a<b>.pdf",
      documentHash: "ab",
      link: "https://x/#firmar=t",
      others: ["<script>"],
      message: "hola <b>jefe</b>",
    });
    expect(m.html).not.toMatch(/<img|<script>|<b>jefe/);
    expect(m.html).toContain("&lt;img");
    expect(m.text).toContain('<img src=x onerror="alert(1)">'); // el texto plano va tal cual
  });

  it("el recordatorio avisa de que los enlaces anteriores ya no valen", async () => {
    const m = inviteEmail({ signerName: "Ana", fileName: "c.pdf", documentHash: "ab", link: "l", others: [], reminder: true });
    expect(m.subject).toMatch(/^Recordatorio/);
    expect(m.text).toContain("ya no funcionan");
  });

  it("el correo final adjunta el recibo conjunto", async () => {
    const m = completedEmail({ name: "Ana", fileName: "c.pdf", signers: ["Ana", "Luis"], receiptJson: "{}" });
    expect(m.attachments).toEqual([{ filename: "c.recibo-conjunto.json", content: "{}", contentType: "application/json" }]);
  });
});

describe("bandeja local (sin SMTP)", () => {
  it("guarda cada correo como .eml y quita saltos de línea del asunto", async () => {
    const outbox = join(dir, "outbox");
    const mailer = createMailer({ OUTBOX_DIR: outbox });
    expect(mailer.mode).toBe("outbox");
    await mailer.send({ to: "ana@example.com", subject: "Hola\r\nBcc: espia@example.com", text: "t", html: "<p>h</p>" });
    const files = readdirSync(outbox);
    expect(files).toHaveLength(1);
    const eml = readFileSync(join(outbox, files[0]!), "utf8");
    expect(eml).toMatch(/^To: ana@example.com/m);
    expect(eml).not.toMatch(/^Bcc:/m); // no hay inyección de cabeceras
  });

  it("con SMTP_HOST usa SMTP", async () => {
    expect(createMailer({ SMTP_HOST: "smtp.example.com" }).mode).toBe("smtp");
  });
});

describe("invitaciones en la API", () => {
  it("los enlaces salen de APP_URL aunque la petición traiga otro Host", async () => {
    const { mailer, sent } = fakeMailer();
    const body = await multipart({ signers: JSON.stringify(people), sendInvites: "true" });
    const res = await app(mailer).inject({
      method: "POST",
      url: "/envelopes",
      payload: body.payload,
      headers: { ...body.headers, host: "atacante.example", "x-forwarded-host": "atacante.example" },
    });
    expect(res.statusCode).toBe(201);
    for (const m of sent) {
      expect(m.text).toContain("https://lacre.example.org/#firmar=");
      expect(m.text + m.html).not.toContain("atacante");
    }
  });

  it("flujo completo: invitar, recordar (rota enlaces) y avisar al completar", async () => {
    const { mailer, sent } = fakeMailer();
    const audit = new AuditLog(join(dir, "audit.log"), keys);
    const a = app(mailer, audit);
    const created = (
      await a.inject({ method: "POST", url: "/envelopes", ...(await multipart({ signers: JSON.stringify(people), sendInvites: "true", notifyEmail: "jefa@example.com", message: "Gracias" })) })
    ).json();

    expect(created.deliveries).toEqual([{ email: "ana@example.com", sent: true }, { email: "luis@example.com", sent: true }]);
    expect(sent.map((m) => m.to)).toEqual(["ana@example.com", "luis@example.com"]);
    const anaLink = `https://lacre.example.org/#firmar=${created.signers[0].token}`;
    expect(sent[0]!.text).toContain(anaLink); // APP_URL, sin barra doble
    expect(sent[0]!.text).toContain("Gracias");
    expect(sent[0]!.text).toContain("Luis Pérez"); // "También firman"
    expect(sent[0]!.text).not.toContain(created.signers[1].token); // nunca el enlace de otra persona

    // Ana firma; recordatorio solo a Luis, con enlace nuevo
    await a.inject({ method: "POST", url: `/envelopes/sign/${created.signers[0].token}`, payload: { typedName: "Ana García", consent: true } });
    const remind = (await a.inject({ method: "POST", url: `/envelopes/admin/${created.adminToken}/remind`, payload: {} })).json();
    expect(remind.renewed.map((r: { email: string }) => r.email)).toEqual(["luis@example.com"]);
    expect(sent.at(-1)!.subject).toMatch(/^Recordatorio/);
    // El enlace antiguo de Luis ya no vale; el nuevo sí
    expect((await a.inject({ method: "GET", url: `/envelopes/sign/${created.signers[1].token}` })).statusCode).toBe(404);
    const newToken = new URL(remind.renewed[0].url).hash.replace("#firmar=", "");
    const signLuis = await a.inject({ method: "POST", url: `/envelopes/sign/${newToken}`, payload: { typedName: "Luis Pérez", consent: true } });
    expect(signLuis.json()).toMatchObject({ complete: true });

    // Correo final a los dos firmantes y a quien creó el sobre, con el recibo adjunto
    const finals = sent.filter((m) => m.subject.includes("firmado por todos"));
    expect(finals.map((m) => m.to).sort()).toEqual(["ana@example.com", "jefa@example.com", "luis@example.com"]);
    expect(JSON.parse(String(finals[0]!.attachments![0]!.content))).toMatchObject({ type: "envelope" });

    const events = audit.tail(50).map((e) => e.event);
    expect(events.filter((e) => e === "envelope_invite")).toHaveLength(3);
    expect(events).toContain("envelope_notify");
  });

  it("si falla un envío, el sobre se crea igual e informa de qué falló", async () => {
    const { mailer } = fakeMailer(["luis@example.com"]);
    const created = (
      await app(mailer).inject({ method: "POST", url: "/envelopes", ...(await multipart({ signers: JSON.stringify(people), sendInvites: "true" })) })
    ).json();
    expect(created.envelopeId).toBeTruthy();
    expect(created.deliveries).toEqual([
      { email: "ana@example.com", sent: true },
      { email: "luis@example.com", sent: false, error: "buzón lleno" },
    ]);
  });

  it("no permite recordar en un sobre completo ni con token de firmante", async () => {
    const { mailer } = fakeMailer();
    const a = app(mailer);
    const c = (await a.inject({ method: "POST", url: "/envelopes", ...(await multipart({ signers: JSON.stringify([people[0]]) })) })).json();
    expect((await a.inject({ method: "POST", url: `/envelopes/admin/${c.signers[0].token}/remind`, payload: {} })).statusCode).toBe(404);
    await a.inject({ method: "POST", url: `/envelopes/sign/${c.signers[0].token}`, payload: { typedName: "Ana García", consent: true } });
    expect((await a.inject({ method: "POST", url: `/envelopes/admin/${c.adminToken}/remind`, payload: {} })).statusCode).toBe(409);
  });

  it("rechaza un email de aviso no válido", async () => {
    const res = await app(fakeMailer().mailer).inject({
      method: "POST",
      url: "/envelopes",
      ...(await multipart({ signers: JSON.stringify(people), notifyEmail: "no-es-email" })),
    });
    expect(res.statusCode).toBe(400);
  });
});
