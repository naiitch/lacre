// Lacre · interfaz. Vanilla JS, sin dependencias.
// Todo el contenido que viene del servidor o de la IA se pinta con textContent
// (nunca innerHTML): un PDF malicioso no puede inyectar HTML en la página.

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

/** Crea un elemento: h("p", { class: "x" }, "texto", otroNodo) */
function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === false || v == null) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const icon = (name, cls = "") => h("img", { src: `assets/icons/${name}`, alt: "", class: cls });

function toast(msg) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (t.hidden = true), 3200);
}

const fmtBytes = (n) => (n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1048576).toFixed(2)} MB`);
const fmtDate = (iso) => new Date(iso).toLocaleString("es-ES", { dateStyle: "long", timeStyle: "short" });
const short = (hex) => `${hex.slice(0, 12)}…${hex.slice(-8)}`;

async function sha256Hex(file) {
  const buf = await crypto.subtle.digest("SHA-256", await file.arrayBuffer());
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function api(path, { file, fields = {}, method = "POST" } = {}) {
  let body;
  if (file || Object.keys(fields).length) {
    body = new FormData();
    for (const [k, v] of Object.entries(fields)) body.append(k, v);
    if (file) body.append("file", file, file.name);
  }
  const res = await fetch(path, { method: body ? method : "GET", body });
  const data = await res.json().catch(() => ({}));
  return { ok: res.ok, status: res.status, data };
}

/* ========================= Navegación ========================= */
const VIEW_NAMES = {
  sign: "Firmar", envelopes: "Sobres", verify: "Verificar", audit: "Auditoría",
  keys: "Claves", about: "Cómo funciona", signer: "Invitación de firma",
};

function showView(name) {
  for (const btn of $$(".nav-item")) {
    const on = btn.dataset.view === name;
    btn.classList.toggle("is-active", on);
    if (on) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  }
  for (const v of $$(".view")) v.hidden = v.dataset.view !== name;
  $("#crumb").textContent = VIEW_NAMES[name];
  if (name === "keys") loadKeys();
  if (name === "envelopes") loadEnvelopes();
  if (name === "audit") { loadAudit(); checkAudit(); loadAutoAnchor(); }
  if (name !== "signer") try { localStorage.setItem("lacre.view", name); } catch {}
}
for (const btn of $$(".nav-item")) btn.addEventListener("click", () => { showView(btn.dataset.view); $("#main").focus(); });

/* ========================= Zonas de arrastre ========================= */
function setupDrop(label, input, onFile) {
  const accept = (file) => file && onFile(file);
  input.addEventListener("change", () => accept(input.files[0]));
  label.addEventListener("dragover", (e) => { e.preventDefault(); label.classList.add("is-over"); });
  label.addEventListener("dragleave", () => label.classList.remove("is-over"));
  label.addEventListener("drop", (e) => {
    e.preventDefault();
    label.classList.remove("is-over");
    accept(e.dataTransfer.files[0]);
  });
}

/** Sacude la zona de arrastre y explica el motivo. */
function rejectDrop(zone, msg) {
  zone.classList.remove("is-rejected");
  void zone.offsetWidth; // reinicia la animación
  zone.classList.add("is-rejected");
  toast(msg);
}

/* ========================= Firmar ========================= */
const sign = { file: null, hash: null, receipt: null, analysisCtrl: null, timer: null };

function setStep(n) {
  for (const s of $$(".step")) {
    const i = Number(s.dataset.step);
    s.classList.toggle("is-current", i === n);
    s.classList.toggle("is-done", i < n);
    $(".step-orb", s).textContent = i < n ? "✓" : String(i);
    if (i === n) s.setAttribute("aria-current", "step");
    else s.removeAttribute("aria-current");
  }
  for (const st of $$(".stage")) st.hidden = Number(st.dataset.stage) !== n;
}

setupDrop($("#sign-drop"), $("#sign-file"), async (file) => {
  if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") return rejectDrop($("#sign-drop"), "Solo se pueden firmar archivos PDF");
  if (state.maxFileBytes && file.size > state.maxFileBytes) return rejectDrop($("#sign-drop"), `El PDF supera ${fmtBytes(state.maxFileBytes)}`);
  sign.file = file;
  $("#sign-drop").hidden = true;
  $("#sign-filecard").hidden = false;
  $("#sign-actions").hidden = false;
  $("#sign-filename").textContent = file.name;
  $("#sign-filesize").textContent = fmtBytes(file.size);
  $("#sign-hash").textContent = "calculando huella…";
  sign.hash = await sha256Hex(file);
  $("#sign-hash").textContent = `SHA-256 ${sign.hash}`;
});

$("#sign-change").addEventListener("click", resetSign);
$("#btn-restart").addEventListener("click", resetSign);

function resetSign() {
  sign.analysisCtrl?.abort();
  clearInterval(sign.timer);
  Object.assign(sign, { file: null, hash: null, receipt: null });
  $("#sign-file").value = "";
  $("#sign-drop").hidden = false;
  $("#sign-filecard").hidden = true;
  $("#sign-actions").hidden = true;
  $("#analysis").replaceChildren();
  $("#confirm-bar").hidden = true;
  $("#confirm-reviewed").checked = false;
  $("#btn-sign").disabled = true;
  setStep(1);
}

$("#btn-analyze").addEventListener("click", async () => {
  setStep(2);
  $("#analysis").replaceChildren();
  $("#confirm-bar").hidden = true;
  $("#analyze-progress").hidden = false;
  $("#progress-hint").textContent = state.ai?.local
    ? `analizando en tu equipo con ${state.ai.model}; sin GPU puede tardar varios minutos`
    : "analizando el documento…";

  // Estimación a partir de la duración del último análisis con este modelo (por página).
  const estimate = estimateMs();
  const bar = $("#analyze-progress .aero-progress");
  bar.classList.toggle("is-indeterminate", !estimate);
  const started = Date.now();
  const tick = () => {
    const ms = Date.now() - started;
    $("#progress-elapsed").textContent = fmtClock(ms);
    if (estimate) {
      const pct = Math.min(95, (ms / estimate) * 100); // nunca 100 % hasta que termine de verdad
      bar.style.setProperty("--pct", `${pct}%`);
      bar.setAttribute("aria-valuenow", String(Math.round(pct)));
      const left = estimate - ms;
      $("#progress-left").textContent = left > 30_000 ? ` · quedan ≈ ${Math.ceil(left / 60_000)} min` : " · casi listo";
    }
  };
  tick();
  clearInterval(sign.timer);
  sign.timer = setInterval(tick, 1000);

  sign.analysisCtrl = new AbortController();
  let result;
  try {
    const fd = new FormData();
    fd.append("file", sign.file, sign.file.name);
    const res = await fetch("/analyze", { method: "POST", body: fd, signal: sign.analysisCtrl.signal });
    result = { status: res.status, data: await res.json() };
  } catch (e) {
    if (e.name === "AbortError") return;
    result = { status: 0, data: { message: e.message } };
  } finally {
    clearInterval(sign.timer);
    $("#analyze-progress").hidden = true;
  }
  if (result.data?.status === "ok") rememberDuration(Date.now() - started);
  renderAnalysis(result);
  $("#confirm-bar").hidden = false;
  notifyDone();
});

const fmtClock = (ms) => {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** Duración del último análisis con este modelo; null si aún no hay ninguno. */
function estimateMs() {
  try {
    const saved = JSON.parse(localStorage.getItem(`lacre.duration.${state.ai?.model}`) ?? "null");
    return saved ? saved.ms : null;
  } catch {
    return null;
  }
}
function rememberDuration(ms) {
  try { localStorage.setItem(`lacre.duration.${state.ai?.model}`, JSON.stringify({ ms })); } catch {}
}

/** Si el usuario se fue a otra pestaña durante los minutos de espera, avisarle en el título. */
function notifyDone() {
  if (!document.hidden && document.hasFocus()) return;
  const original = document.title;
  document.title = "✓ Análisis listo · Lacre";
  const restore = () => { document.title = original; window.removeEventListener("focus", restore); };
  window.addEventListener("focus", restore);
}

$("#btn-skip-analysis").addEventListener("click", () => {
  sign.analysisCtrl?.abort();
  clearInterval(sign.timer);
  $("#analyze-progress").hidden = true;
  $("#analysis").replaceChildren(
    h("div", { class: "alert" }, icon("vista_info.ico"),
      h("div", {}, h("h3", {}, "Análisis omitido"), h("p", {}, "Vas a firmar sin ayuda de la IA. Asegúrate de haber leído el documento."))),
  );
  $("#confirm-bar").hidden = false;
});

$("#btn-sign-direct").addEventListener("click", () => {
  setStep(2);
  $("#btn-skip-analysis").click();
});

$("#confirm-reviewed").addEventListener("change", (e) => ($("#btn-sign").disabled = !e.target.checked));

function renderAnalysis({ status, data }) {
  const out = $("#analysis");
  if (status === 503) {
    out.replaceChildren(h("div", { class: "alert" }, icon("vista_info.ico"),
      h("div", {}, h("h3", {}, "IA no configurada"), h("p", {}, "Puedes firmar igualmente. Para activar el análisis revisa EXTRACTOR en el archivo .env."))));
    return;
  }
  if (data.status !== "ok") {
    const reasons = {
      refused: "El modelo ha rechazado analizar este documento.",
      truncated: "La respuesta del modelo se cortó.",
      invalid_output: "El modelo no devolvió un análisis válido.",
      api_error: "No se pudo contactar con la IA.",
    };
    out.replaceChildren(h("div", { class: "alert" }, icon("vista_warning.ico"),
      h("div", {}, h("h3", {}, "Necesita revisión manual"),
        h("p", {}, reasons[data.reason] ?? data.message ?? "Error desconocido."),
        data.detail && h("p", { class: "muted" }, data.detail))));
    return;
  }

  const a = data.analysis;
  const unverified = new Set(data.unverifiedQuotes ?? []);
  const quote = (q) => h("q", { class: `quote ${unverified.has(q) ? "bad" : "ok"}` }, q);
  const nodes = [];

  if (a.suspiciousContent.length) {
    nodes.push(h("div", { class: "alert danger", role: "alert" }, icon("vista_warning.ico"),
      h("div", {}, h("h3", {}, "Posible manipulación: el documento contiene instrucciones dirigidas a una IA"),
        h("p", {}, "La IA no las ha obedecido. Revisa por qué están ahí; pueden estar ocultas (texto blanco o diminuto)."),
        a.suspiciousContent.map((s) => h("blockquote", {}, s)))));
  }
  if (unverified.size) {
    nodes.push(h("div", { class: "alert" }, icon("vista_info.ico"),
      h("div", {}, h("h3", {}, `${unverified.size} cita(s) no aparecen en el documento`),
        h("p", {}, "La IA puede haberse equivocado en esos datos. Están marcadas con ⚠."))));
  }

  // Semáforo: de un vistazo, cuántos riesgos hay de cada gravedad.
  const count = (sev) => a.risks.filter((r) => r.severity === sev).length;
  const verdict = count("alta") ? ["alta", "Revisa con calma antes de firmar"]
    : count("media") ? ["media", "Hay puntos a tener en cuenta"]
    : ["baja", "Sin riesgos relevantes detectados"];

  nodes.push(h("div", { class: "summary-card" },
    h("div", { class: "traffic" },
      h("div", { class: "lights", "aria-hidden": "true" },
        ["alta", "media", "baja"].map((s) => h("span", { class: `lamp ${s} ${s === verdict[0] ? "on" : ""}` }))),
      h("div", {},
        h("div", { class: "traffic-title" }, verdict[1]),
        h("div", { class: "traffic-counts" },
          ["alta", "media", "baja"].map((s) => h("span", { class: `count ${s}` }, `${count(s)} ${s}`))))),
    h("h3", {}, a.title || "Documento"),
    h("p", {}, a.summary),
    h("div", { class: "meta" },
      h("span", { class: "chip" }, a.documentType),
      h("span", { class: `chip ${state.ai?.local ? "local" : "cloud"}` }, state.ai?.local ? "🔒 analizado en local" : "☁ analizado en la nube"),
      h("span", { class: "chip" }, data.model),
      data.text?.source === "ocr" && h("span", { class: "chip ocr", title: "El PDF es una imagen escaneada: el texto se ha reconocido con OCR en este equipo" },
        `🔍 escaneado · OCR ${data.text.confidence ?? "?"} %`))));
  if (data.text?.skippedPages) {
    nodes.splice(nodes.length - 1, 0, h("div", { class: "alert" }, icon("vista_info.ico"),
      h("div", {}, h("h3", {}, `${data.text.skippedPages} página(s) sin analizar`),
        h("p", {}, "El documento supera el máximo de páginas para OCR (OCR_MAX_PAGES). Revisa esas páginas a mano."))));
  }
  if (data.text?.source === "ocr" && (data.text.confidence ?? 100) < 70) {
    nodes.splice(nodes.length - 1, 0, h("div", { class: "alert" }, icon("vista_warning.ico"),
      h("div", {}, h("h3", {}, "Escaneado de baja calidad"),
        h("p", {}, `El OCR solo ha reconocido el texto con un ${data.text.confidence} % de confianza: los datos extraídos pueden tener errores.`))));
  }

  const risks = [...a.risks].sort((x, y) => ["alta", "media", "baja"].indexOf(x.severity) - ["alta", "media", "baja"].indexOf(y.severity));
  if (risks.length) {
    nodes.push(h("h3", { class: "view-title", style: "font-size:17px;margin:4px 0 8px" }, `Riesgos para quien firma (${risks.length})`));
    nodes.push(h("div", { class: "risks" }, risks.map((r) =>
      h("div", { class: `risk ${r.severity}` },
        h("span", { class: `sev ${r.severity}` }, r.severity),
        h("div", {}, h("div", { class: "item-main" }, r.description), quote(r.quote))))));
  }

  const panel = (title, ico, items, render) => items.length
    ? h("section", { class: "panel" }, h("h3", {}, icon(ico), title), items.map(render))
    : null;
  nodes.push(h("div", { class: "grid" },
    panel("Partes", "contacts.png", a.parties, (p) => h("div", { class: "item" }, h("div", { class: "item-main" }, p.name), h("div", { class: "item-sub" }, p.role), quote(p.quote))),
    panel("Importes", "wallet.png", a.amounts, (m) => h("div", { class: "item" }, h("div", { class: "item-main" }, `${m.value} ${m.value.includes(m.currency) ? "" : m.currency}`), h("div", { class: "item-sub" }, m.concept), quote(m.quote))),
    panel("Fechas", "clock.png", a.dates, (d) => h("div", { class: "item" }, h("div", { class: "item-main" }, d.date), h("div", { class: "item-sub" }, d.meaning), quote(d.quote))),
  ));
  out.replaceChildren(...nodes);
}

$("#btn-sign").addEventListener("click", async () => {
  $("#btn-sign").disabled = true;
  const { ok, data } = await api("/sign", { file: sign.file });
  if (!ok) {
    $("#btn-sign").disabled = false;
    return toast(data.message ?? "No se pudo firmar");
  }
  sign.receipt = data;
  renderReceipt(data);
  addHistory(data);
  setStep(3);
});

const tsaHost = (url) => { try { return new URL(url).hostname.replace(/^timestamp\./, ""); } catch { return url; } };

/** Fila del sello de tiempo. `check` es el resultado de /verify (si lo hay). */
function timestampRow(r, check) {
  if (check === undefined) {
    // Recién firmado: el servidor ya comprobó el sello antes de añadirlo.
    return r.timestamp
      ? h("span", { class: "ts ok" }, `✓ ${fmtDateSec(r.timestamp.genTime)} · ${tsaHost(r.timestamp.tsa)}`)
      : h("span", { class: "ts none" }, "Sin sello: ninguna autoridad respondió. La fecha solo la acredita este servidor.");
  }
  if (check === null) return h("span", { class: "ts none" }, "El recibo no tiene sello de tiempo");
  if (!check.valid) {
    const why = { sello_no_corresponde: "no corresponde a esta firma", firma_tsa_invalida: "la firma de la autoridad no es válida", sello_mal_formado: "está dañado" };
    return h("span", { class: "ts bad" }, `⚠ El sello ${why[check.reason] ?? "no es válido"}`);
  }
  return h("span", { class: `ts ${check.trusted ? "ok" : "warn"}` },
    `${check.trusted ? "✓" : "⚠"} ${fmtDateSec(check.genTime)} · ${check.tsaName}`,
    !check.trusted && h("small", {}, "Autoridad sin raíz de confianza configurada"),
    check.clockSkew && h("small", {}, "La hora del servidor y la de la autoridad difieren más de 10 min"));
}
const fmtDateSec = (iso) => new Date(iso).toLocaleString("es-ES", { dateStyle: "long", timeStyle: "medium" });

function receiptDetails(r, check) {
  return h("dl", { class: "kv" },
    h("dt", {}, "Documento"), h("dd", {}, r.fileName),
    h("dt", {}, "Tamaño"), h("dd", {}, fmtBytes(r.size)),
    h("dt", {}, "Firmado"), h("dd", {}, fmtDate(r.signedAt)),
    h("dt", {}, "Sello de tiempo"), h("dd", {}, timestampRow(r, check)),
    h("dt", {}, "Huella"), h("dd", {}, h("code", { title: r.documentHash }, short(r.documentHash))),
    h("dt", {}, "Clave"), h("dd", {}, h("code", {}, r.kid)),
    h("dt", {}, "Algoritmo"), h("dd", {}, `${r.alg} sobre ${r.hashAlg}`));
}

function renderReceipt(r) {
  $("#receipt").replaceChildren(
    icon("vista_firewall_status_1.ico", "seal"),
    h("div", {}, h("h3", {}, "Documento firmado"), receiptDetails(r)));
}

$("#btn-download").addEventListener("click", () => {
  const r = sign.receipt;
  const blob = new Blob([JSON.stringify(r, null, 2)], { type: "application/json" });
  const a = h("a", { href: URL.createObjectURL(blob), download: `${r.fileName.replace(/\.pdf$/i, "")}.recibo.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
});
$("#btn-copy").addEventListener("click", async () => {
  await navigator.clipboard.writeText(JSON.stringify(sign.receipt, null, 2));
  toast("Recibo copiado");
});

// Atajo: lleva el PDF y el recibo recién firmados a Verificar y lo comprueba.
$("#btn-verify-now").addEventListener("click", () => {
  setVerifyPdf(sign.file);
  setVerifyReceipt(sign.receipt, `${sign.receipt.fileName.replace(/\.pdf$/i, "")}.recibo.json`);
  showView("verify");
  $("#btn-verify").click();
});

/* ========================= Sobres: crear ========================= */
function showStage(name) {
  for (const st of $$(".stage")) st.hidden = st.dataset.stage !== name;
}

function addSignerRow(name = "", email = "") {
  const row = h("div", { class: "signer-row" },
    h("label", {}, h("span", {}, "Nombre completo"), h("input", { type: "text", class: "aero-input", value: name, autocomplete: "off", maxlength: "100", required: true })),
    h("label", {}, h("span", {}, "Email"), h("input", { type: "email", class: "aero-input", value: email, autocomplete: "off", maxlength: "200", required: true })),
    h("button", { class: "icon-btn", type: "button", "aria-label": "Quitar firmante", onclick: () => { if ($$(".signer-row").length > 1) row.remove(); } }, "✕"));
  $("#signer-rows").append(row);
  $("input", row).focus();
}

$("#btn-envelope").addEventListener("click", () => {
  setStep(2);
  showStage("envelope");
  // Opciones de correo según lo que tenga configurado el servidor.
  const mode = state.mail;
  $("#mail-box").hidden = !mode;
  $("#opt-send-invites").checked = !!mode;
  $("#mail-mode-note").textContent = mode === "outbox"
    ? "Modo de prueba: no hay SMTP configurado, así que los correos se guardan en la carpeta outbox/ del servidor en lugar de enviarse."
    : "Se enviarán desde el servidor de correo configurado.";
  $("#signer-rows").replaceChildren();
  addSignerRow();
  addSignerRow();
});
$("#btn-add-signer").addEventListener("click", () => ($$(".signer-row").length < 10 ? addSignerRow() : toast("Máximo 10 firmantes")));
$("#btn-envelope-cancel").addEventListener("click", () => { setStep(1); showStage("1"); });
$("#btn-restart-envelope").addEventListener("click", resetSign);
$("#btn-go-envelopes").addEventListener("click", () => { resetSign(); showView("envelopes"); });

$("#btn-create-envelope").addEventListener("click", async () => {
  const signers = $$(".signer-row").map((r) => {
    const [n, e] = $$("input", r);
    return { name: n.value.trim(), email: e.value.trim() };
  });
  const btn = $("#btn-create-envelope");
  btn.disabled = true;
  const sendInvites = state.mail && $("#opt-send-invites").checked;
  const fields = {
    signers: JSON.stringify(signers),
    sendInvites: String(!!sendInvites),
    message: $("#invite-message").value,
    notifyEmail: $("#notify-email").value,
  };
  const { ok, data } = await api("/envelopes", { file: sign.file, fields });
  btn.disabled = false;
  if (!ok) return toast(data.message ?? "No se pudo crear el sobre");

  const linkFor = (t) => `${location.origin}/#firmar=${t}`;
  saveEnvelope({
    id: data.envelopeId, adminToken: data.adminToken, fileName: sign.file.name, createdAt: new Date().toISOString(),
    links: data.signers.map((s) => ({ name: s.name, email: s.email, url: linkFor(s.token) })),
  });
  const delivery = (email) => data.deliveries?.find((d) => d.email === email);
  $("#envelope-links").replaceChildren(...data.signers.map((s) => linkItem(s.name, s.email, linkFor(s.token), delivery(s.email))));
  const failed = (data.deliveries ?? []).filter((d) => !d.sent).length;
  $("#envelope-done-text").textContent = !data.deliveries
    ? "Envía a cada persona su enlace (por email, chat…). Cuando firmen todos, el recibo conjunto aparecerá en Sobres."
    : failed
      ? `Hemos enviado las invitaciones, pero ${failed} no se ${failed === 1 ? "pudo" : "pudieron"} entregar: copia ese enlace y envíalo tú.`
      : `Invitaciones enviadas${state.mail === "outbox" ? " (a la bandeja de prueba outbox/)" : ""}. Cuando firmen todos, recibiréis el recibo conjunto.`;
  setStep(3);
  showStage("envelope-done");
});

function linkItem(name, email, url, delivery) {
  return h("li", { class: "link-item" },
    icon("mail.png"),
    h("div", { class: "link-text" },
      h("strong", {}, name,
        delivery && h("span", { class: `sent ${delivery.sent ? "ok" : "bad"}` }, delivery.sent ? " ✉ enviado" : ` ✗ no enviado: ${delivery.error}`)),
      h("span", {}, email), h("code", {}, url)),
    h("button", { class: "aero-btn", onclick: async () => { await navigator.clipboard.writeText(url); toast(`Enlace de ${name} copiado`); } }, "Copiar"));
}

/* ========================= Sobres: seguimiento ========================= */
function loadMyEnvelopes() {
  try { return JSON.parse(localStorage.getItem("lacre.envelopes") ?? "[]"); } catch { return []; }
}
function saveEnvelope(e) {
  try { localStorage.setItem("lacre.envelopes", JSON.stringify([e, ...loadMyEnvelopes()].slice(0, 30))); } catch {}
}

async function loadEnvelopes() {
  const mine = loadMyEnvelopes();
  const list = $("#envelope-list");
  if (!mine.length) {
    list.replaceChildren(h("div", { class: "empty" }, icon("vista_collab.ico"),
      h("p", {}, "Aún no has creado ningún sobre. En ", h("em", {}, "Firmar"), ", elige un PDF y pulsa «Firmar con varias personas».")));
    return;
  }
  const cards = await Promise.all(mine.map(async (e) => {
    const { ok, data } = await api(`/envelopes/admin/${encodeURIComponent(e.adminToken)}`, { method: "GET" });
    if (!ok) return h("div", { class: "env-card" }, h("strong", {}, e.fileName), h("p", { class: "muted" }, "No disponible en este servidor"));
    const done = data.signers.filter((s) => s.signedAt).length;
    const total = data.signers.length;
    return h("article", { class: `env-card ${data.complete ? "complete" : ""}` },
      h("header", { class: "env-head" },
        icon(data.complete ? "vista_firewall_status_1.ico" : "vista_collab.ico"),
        h("div", {}, h("strong", {}, data.fileName), h("div", { class: "muted" }, `Creado ${fmtDate(data.createdAt)}`)),
        h("span", { class: `badge ${data.complete ? "" : "pending"}` }, data.complete ? "completo" : `${done} de ${total}`)),
      h("div", { class: "aero-progress small" }, h("span", { style: `--pct:${(done / total) * 100}%` })),
      h("ul", { class: "env-signers" }, data.signers.map((s) => {
        const link = e.links?.find((l) => l.email === s.email);
        return h("li", {},
          h("span", { class: `dot ${s.signedAt ? "on" : ""}` }),
          h("span", {}, s.name, h("small", {}, ` · ${s.email}`)),
          h("span", { class: "muted" }, s.signedAt ? `firmó ${fmtDate(s.signedAt)}` : "pendiente"),
          !s.signedAt && link && h("button", { class: "link-btn", onclick: async () => { await navigator.clipboard.writeText(link.url); toast(`Enlace de ${s.name} copiado`); } }, "copiar enlace"));
      })),
      h("div", { class: "actions" },
        h("a", { class: "aero-btn", href: `/envelopes/admin/${encodeURIComponent(e.adminToken)}/pdf`, target: "_blank", rel: "noopener" }, "Ver PDF"),
        !data.complete && h("button", { class: "aero-btn", onclick: (ev) => remind(e, ev.currentTarget) },
          icon("mail.png"), state.mail ? "Recordar a quien falta" : "Renovar enlaces pendientes"),
        data.complete && h("button", { class: "aero-btn primary", onclick: () => downloadJson(data.receipt, `${data.fileName.replace(/\.pdf$/i, "")}.recibo-conjunto.json`) }, "Descargar recibo conjunto")));
  }));
  list.replaceChildren(...cards);
}

/** Recordatorio: el servidor genera enlaces nuevos (los viejos dejan de valer) y los envía si hay correo. */
async function remind(env, btn) {
  const msg = state.mail
    ? "Se enviará un recordatorio con un enlace NUEVO a quienes faltan. Los enlaces anteriores dejarán de funcionar. ¿Continuar?"
    : "Se generarán enlaces NUEVOS para quienes faltan y los anteriores dejarán de funcionar. Tendrás que enviarlos tú. ¿Continuar?";
  if (!confirm(msg)) return;
  btn.disabled = true;
  const res = await fetch(`/envelopes/admin/${encodeURIComponent(env.adminToken)}/remind`, {
    method: "POST", headers: { "content-type": "application/json" }, body: "{}",
  });
  const data = await res.json();
  btn.disabled = false;
  if (!res.ok) return toast(data.message ?? "No se pudo enviar el recordatorio");

  // Actualizamos los enlaces guardados en este navegador.
  const all = loadMyEnvelopes();
  const mine = all.find((x) => x.id === env.id);
  if (mine) {
    for (const r of data.renewed) {
      const l = mine.links.find((x) => x.email === r.email);
      if (l) l.url = r.url;
    }
    try { localStorage.setItem("lacre.envelopes", JSON.stringify(all)); } catch {}
  }
  const failed = (data.deliveries ?? []).filter((d) => !d.sent).length;
  toast(data.deliveries
    ? failed ? `Recordatorio enviado; ${failed} no se pudo entregar` : `Recordatorio enviado a ${data.renewed.length} persona(s)`
    : `${data.renewed.length} enlace(s) renovado(s): cópialos y envíalos`);
  loadEnvelopes();
}

function downloadJson(obj, name) {
  const blob = new Blob([JSON.stringify(obj, null, 2)], { type: "application/json" });
  const a = h("a", { href: URL.createObjectURL(blob), download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ========================= Firmante (enlace de invitación) ========================= */
async function openSignerLink(token) {
  showView("signer");
  const body = $("#signer-body");
  const { ok, data } = await api(`/envelopes/sign/${encodeURIComponent(token)}`, { method: "GET" });
  if (!ok) {
    body.replaceChildren(h("div", { class: "verdict invalid" }, icon("vista_firewall_status_3.ico", "seal"),
      h("div", {}, h("h3", {}, "Enlace no válido"), h("p", {}, data.message ?? "Pide a quien te lo envió un enlace nuevo."))));
    return;
  }
  const others = h("ul", { class: "env-signers" }, data.signers.map((s) =>
    h("li", {}, h("span", { class: `dot ${s.signed ? "on" : ""}` }), h("span", {}, s.name), h("span", { class: "muted" }, s.signed ? "ha firmado" : "pendiente"))));
  const docCard = h("div", { class: "filecard" }, icon("notes.png"),
    h("div", { class: "filecard-text" }, h("strong", {}, data.fileName), h("span", {}, fmtBytes(data.size)), h("code", { class: "hash" }, `SHA-256 ${data.documentHash}`)),
    h("a", { class: "aero-btn", href: `/envelopes/sign/${encodeURIComponent(token)}/pdf`, target: "_blank", rel: "noopener" }, "Abrir PDF"));

  if (data.me.signedAt) {
    body.replaceChildren(docCard,
      h("div", { class: "receipt", style: "margin-top:14px" }, icon("vista_firewall_status_1.ico", "seal"),
        h("div", {}, h("h3", {}, "Ya has firmado"), h("p", {}, `${data.me.name} · ${fmtDateSec(data.me.signedAt)}`))),
      h("h3", { class: "sub-title" }, "Firmantes"), others);
    return;
  }

  const nameInput = h("input", { type: "text", class: "aero-input", autocomplete: "name", placeholder: data.me.name });
  const consent = h("input", { type: "checkbox" });
  const btn = h("button", { class: "aero-btn primary", disabled: true }, icon("vista_firewall_1.ico"), "Firmar");
  const update = () => (btn.disabled = !(consent.checked && nameInput.value.trim()));
  nameInput.addEventListener("input", update);
  consent.addEventListener("change", update);
  btn.addEventListener("click", async () => {
    btn.disabled = true;
    const res = await fetch(`/envelopes/sign/${encodeURIComponent(token)}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ typedName: nameInput.value, consent: consent.checked }),
    });
    const out = await res.json();
    if (!res.ok) { update(); return toast(out.message ?? "No se pudo firmar"); }
    toast(out.complete ? "Firmado. ¡Eras la última persona: el documento está completo!" : "Firmado");
    openSignerLink(token);
  });

  body.replaceChildren(
    h("p", { class: "lead" }, `Hola, ${data.me.name}. Lee el documento antes de firmar.`),
    docCard,
    h("h3", { class: "sub-title" }, "Firmantes"), others,
    h("div", { class: "sign-box" },
      h("label", {}, h("span", {}, "Escribe tu nombre completo para firmar"), nameInput),
      h("label", { class: "check" }, consent, h("span", {}, data.consentText)),
      h("div", { class: "actions" }, btn),
      h("p", { class: "note" }, "Se registrará la huella exacta del PDF, tu nombre y la hora, certificada por una autoridad de sellado de tiempo.")));
}

/* ========================= Historial (solo este navegador) ========================= */
function loadHistory() {
  try { return JSON.parse(localStorage.getItem("lacre.history") ?? "[]"); } catch { return []; }
}
function addHistory(r) {
  const list = [{ name: r.fileName, at: r.signedAt }, ...loadHistory()].slice(0, 6);
  try { localStorage.setItem("lacre.history", JSON.stringify(list)); } catch {}
  renderHistory();
}
function renderHistory() {
  const list = loadHistory();
  $("#history").replaceChildren(...(list.length
    ? list.map((i) => h("li", { title: i.name }, i.name, h("time", { datetime: i.at }, fmtDate(i.at))))
    : [h("li", { class: "muted" }, "Aún nada")]));
}

/* ========================= Verificar ========================= */
const ver = { pdf: null, receipt: null };
const updateVerifyBtn = () => ($("#btn-verify").disabled = !(ver.pdf && ver.receipt));

function setVerifyPdf(file) {
  ver.pdf = file;
  $("#verify-pdf-label").textContent = file.name;
  $("#verify-pdf-drop").classList.add("is-filled");
  $("#verify-result").replaceChildren();
  updateVerifyBtn();
}
function setVerifyReceipt(receipt, name) {
  ver.receipt = receipt;
  $("#verify-rec-label").textContent = name;
  $("#verify-rec-drop").classList.add("is-filled");
  $("#verify-result").replaceChildren();
  updateVerifyBtn();
}
setupDrop($("#verify-pdf-drop"), $("#verify-pdf"), setVerifyPdf);
setupDrop($("#verify-rec-drop"), $("#verify-rec"), async (file) => {
  try {
    setVerifyReceipt(JSON.parse(await file.text()), file.name);
  } catch {
    ver.receipt = null;
    rejectDrop($("#verify-rec-drop"), "El recibo no es un JSON válido");
    updateVerifyBtn();
  }
});

const REASONS = {
  documento_modificado: ["El documento ha sido modificado", "El PDF no coincide byte a byte con el que se firmó."],
  firma_invalida: ["El recibo ha sido alterado", "La firma no corresponde a los datos del recibo (fecha, huella o nombre cambiados)."],
  clave_desconocida: ["Clave desconocida", "Este recibo se firmó con una clave que este servidor no conoce."],
  recibo_mal_formado: ["Recibo no válido", "El archivo no tiene el formato de un recibo de Lacre."],
  version_no_soportada: ["Versión no soportada", "El recibo es de una versión que este servidor no entiende."],
};

$("#btn-verify").addEventListener("click", async () => {
  $("#btn-verify").disabled = true;
  const { data } = await api("/verify", { file: ver.pdf, fields: { receipt: JSON.stringify(ver.receipt) } });
  updateVerifyBtn();
  const box = $("#verify-result");
  if (data.type === "envelope") return renderEnvelopeVerdict(box, data);
  if (data.valid) {
    box.replaceChildren(h("div", { class: "verdict" },
      icon("vista_firewall_status_1.ico", "seal"),
      h("div", {}, h("h3", {}, "Documento íntegro y firmado"), receiptDetails(ver.receipt, data.timestamp))));
  } else {
    const [title, text] = REASONS[data.reason] ?? ["No se pudo verificar", data.message ?? ""];
    box.replaceChildren(h("div", { class: "verdict invalid" },
      icon("vista_firewall_status_3.ico", "seal"),
      h("div", {}, h("h3", {}, title), h("p", {}, text))));
  }
});

/* ========================= Auditoría ========================= */
const EVENT_LABELS = {
  service_start: ["Inicio del servicio", "vista_pc_1.ico"],
  sign: ["Firma", "notes.png"],
  verify: ["Verificación", "vista_firewall_1.ico"],
  analyze: ["Análisis con IA", "vista_search_globe.ico"],
  anchor: ["Anclaje", "clock.png"],
  envelope_create: ["Sobre creado", "mail.png"],
  envelope_sign: ["Firma en sobre", "vista_collab.ico"],
  envelope_complete: ["Sobre completo", "vista_firewall_status_1.ico"],
  envelope_invite: ["Invitación", "mail.png"],
  envelope_notify: ["Aviso final", "mail.png"],
};
const CHAIN_FAILURES = {
  linea_ilegible: "una línea está dañada",
  secuencia_rota: "falta una entrada o se ha insertado otra",
  enlace_roto: "una entrada no enlaza con la anterior (orden alterado)",
  hash_incorrecto: "el contenido de una entrada ha sido modificado",
  clave_desconocida: "una entrada está firmada con una clave ajena",
  firma_invalida: "la firma de una entrada no es válida",
  anclaje_invalido: "un sello de anclaje no corresponde",
};

function eventDetail(e) {
  const d = e.data;
  switch (e.event) {
    case "sign": return `${d.fileName} · ${d.tsa ? "con sello" : "sin sello"}`;
    case "verify": return `${d.result === "valido" ? "✓ íntegro" : `✗ ${d.result}`} · sello: ${d.timestamp ?? "—"}`;
    case "analyze": return `${d.status === "ok" ? "✓" : "⚠"} ${d.status} · ${d.model ?? ""}`;
    case "anchor": return `Hasta #${d.headSeq} sellado por ${tsaHost(d.tsa)}`;
    case "envelope_create": return `${d.fileName} · ${d.signers} firmantes`;
    case "envelope_sign": return `${d.signer} · ${d.tsa ? "con sello" : "sin sello"}`;
    case "envelope_complete": return `Sobre ${String(d.envelopeId).slice(0, 8)}… cerrado`;
    case "envelope_invite": return `${d.reminder ? "Recordatorio" : "Invitación"} a ${d.to} · ${d.ok ? "✓ enviada" : "✗ falló"}`;
    case "envelope_notify": return `Recibo enviado a ${d.sent} persona(s)${d.failed ? ` · ${d.failed} fallaron` : ""}`;
    case "service_start": return `Clave ${String(d.kid).slice(0, 8)}… · IA ${d.ai ?? "—"}`;
    default: return "";
  }
}

const fmtShort = (iso) => new Date(iso).toLocaleString("es-ES", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });

async function loadAudit() {
  const { ok, data } = await api("/audit?limit=100", { method: "GET" });
  if (!ok) return $("#audit-rows").replaceChildren(h("tr", {}, h("td", { colspan: 5 }, data.message ?? "No disponible")));
  $("#audit-rows").replaceChildren(...data.entries.map((e) => {
    const [label, ico] = EVENT_LABELS[e.event] ?? [e.event, "vista_info.ico"];
    return h("tr", {},
      h("td", { class: "num" }, e.seq),
      h("td", {}, h("time", { datetime: e.at, title: fmtDateSec(e.at) }, fmtShort(e.at))),
      h("td", {}, h("span", { class: "evt" }, icon(ico), label)),
      h("td", {}, eventDetail(e)),
      h("td", {}, h("code", { title: e.hash }, `${e.hash.slice(0, 10)}…`)));
  }));
}

async function checkAudit() {
  const box = $("#audit-health");
  box.replaceChildren(h("div", { class: "health" }, h("div", { class: "aero-progress is-indeterminate" }, h("span"))));
  const [{ data }, { data: auto }] = await Promise.all([api("/audit/verify", { method: "GET" }), api("/audit/auto", { method: "GET" })]);
  // La cadena puede ser coherente y aun así faltar el final: eso solo lo delatan las pruebas externas.
  const missing = auto?.proofs?.problems ?? [];
  if (data.valid && missing.length) {
    const firstSeq = Math.min(...missing.map((m) => m.seq ?? Infinity));
    box.replaceChildren(h("div", { class: "verdict invalid", role: "alert" }, icon("vista_firewall_status_3.ico", "seal"),
      h("div", {}, h("h3", {}, "Falta el final del registro"),
        h("p", {}, `La cadena que queda es coherente (${data.entries} eventos), pero una prueba guardada fuera demuestra que existía la entrada #${firstSeq} y ya no está o ha cambiado. Alguien ha borrado o reescrito el final.`))));
    return;
  }
  box.replaceChildren(data.valid
    ? h("div", { class: "verdict" }, icon("vista_firewall_status_1.ico", "seal"),
        h("div", {}, h("h3", {}, "Cadena íntegra"),
          h("dl", { class: "kv" },
            h("dt", {}, "Eventos"), h("dd", {}, data.entries),
            h("dt", {}, "Anclajes"), h("dd", {}, data.anchors),
            h("dt", {}, "Último anclaje"), h("dd", {}, data.lastAnchorAt ? fmtDateSec(data.lastAnchorAt) : "nunca: ancla para proteger también el final"),
            h("dt", {}, "Cabeza"), h("dd", {}, h("code", { title: data.headHash }, short(data.headHash))))))
    : h("div", { class: "verdict invalid", role: "alert" }, icon("vista_firewall_status_3.ico", "seal"),
        h("div", {}, h("h3", {}, `Cadena rota en la entrada #${data.brokenAt}`),
          h("p", {}, `Motivo: ${CHAIN_FAILURES[data.reason] ?? data.reason}. El registro ha sido manipulado o dañado a partir de ese punto.`))));
}

$("#btn-audit-verify").addEventListener("click", () => { checkAudit(); loadAutoAnchor(); });

const ago = (iso) => {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return min < 1 ? "hace un momento" : min < 60 ? `hace ${min} min` : min < 1440 ? `hace ${Math.round(min / 60)} h` : `hace ${Math.round(min / 1440)} días`;
};

async function loadAutoAnchor() {
  const box = $("#audit-auto");
  const { ok, data } = await api("/audit/auto", { method: "GET" });
  if (!ok || !data.enabled) return box.replaceChildren();
  const c = data.config;
  const rules = [
    c.everyMinutes > 0 && `cada ${c.everyMinutes} min`,
    c.everyEvents > 0 && `cada ${c.everyEvents} eventos`,
    c.onEnvelopeComplete && "al cerrar cada sobre",
  ].filter(Boolean).join(" · ") || "desactivado";

  const p = data.proofs;
  const proofsLine = !c.proofsDir
    ? h("span", { class: "ts warn" }, "⚠ Sin carpeta externa (AUDIT_ANCHOR_DIR): las pruebas solo quedan en el registro, que es justo lo que podría borrarse.")
    : p && p.problems.length
      ? h("span", { class: "ts bad" }, `✗ ${p.problems.length} de ${p.total} pruebas no cuadran: falta o ha cambiado el final del registro`)
      : h("span", { class: "ts ok" }, p?.total === 1
        ? `✓ 1 prueba en ${c.proofsDir}, presente en el registro`
        : `✓ ${p?.total ?? 0} pruebas en ${c.proofsDir}, todas presentes`);

  box.replaceChildren(h("section", { class: "auto-card", "aria-label": "Anclaje automático" },
    h("header", {}, icon("clock.png"), h("h3", {}, "Anclaje automático"), h("span", { class: "badge" }, "activo")),
    h("dl", { class: "kv" },
      h("dt", {}, "Cuándo"), h("dd", {}, rules),
      h("dt", {}, "Último"), h("dd", {}, data.lastAnchorAt ? `${ago(data.lastAnchorAt)} · hasta la entrada #${data.lastAnchorSeq}` : "todavía ninguno"),
      h("dt", {}, "Pendiente"), h("dd", {}, data.pendingEvents ? `${data.pendingEvents} eventos sin anclar` : "nada, todo anclado"),
      data.lastError && h("dt", {}, "Último error"), data.lastError && h("dd", {}, h("span", { class: "ts warn" }, data.lastError)),
      h("dt", {}, "Pruebas"), h("dd", {}, proofsLine))));
}

$("#btn-audit-anchor").addEventListener("click", async () => {
  const btn = $("#btn-audit-anchor");
  btn.disabled = true;
  const res = await fetch("/audit/anchor", { method: "POST" });
  const ok = res.ok;
  const data = await res.json().catch(() => ({}));
  btn.disabled = false;
  if (!ok) return toast(data.message ?? "No se pudo anclar");
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
  const a = h("a", { href: URL.createObjectURL(blob), download: `anclaje-${data.seq}.json` });
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  toast(`Anclado hasta la entrada #${data.seq}. Prueba descargada.`);
  loadAudit();
  checkAudit();
});

$("#audit-proof-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  let proof;
  try { proof = JSON.parse(await file.text()); } catch { return toast("La prueba no es un JSON válido"); }
  const res = await fetch("/audit/check-proof", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(proof) });
  const data = await res.json();
  const msg = {
    presente: ["✓ La entrada anclada sigue en el registro", "verdict"],
    ausente: [`✗ La entrada #${proof.seq} ya no existe: han borrado el final del registro`, "verdict invalid"],
    distinta: [`✗ La entrada #${proof.seq} ha cambiado desde que se ancló`, "verdict invalid"],
  }[data.status] ?? [data.message ?? "Prueba no válida", "verdict invalid"];
  $("#audit-health").replaceChildren(h("div", { class: msg[1] },
    icon(msg[1] === "verdict" ? "vista_firewall_status_1.ico" : "vista_firewall_status_3.ico", "seal"),
    h("div", {}, h("h3", {}, msg[0]), h("p", { class: "muted" }, `Prueba del ${fmtDateSec(proof.timestamp?.genTime ?? "")}`))));
});

const ENVELOPE_REASONS = {
  documento_modificado: ["El documento ha sido modificado", "El PDF no coincide con el que firmaron."],
  firma_invalida: ["El recibo conjunto ha sido alterado", "Se ha cambiado algo del sobre (firmantes, fechas o huella)."],
  atestacion_invalida: ["Una firma no es válida", "La firma de una persona ha sido alterada o pertenece a otro documento."],
  clave_desconocida: ["Clave desconocida", "El sobre se firmó con una clave que este servidor no conoce."],
  recibo_mal_formado: ["Recibo no válido", "El archivo no tiene el formato de un recibo conjunto."],
};

function renderEnvelopeVerdict(box, data) {
  if (!data.valid) {
    const [title, text] = ENVELOPE_REASONS[data.reason] ?? ["No se pudo verificar", ""];
    box.replaceChildren(h("div", { class: "verdict invalid" }, icon("vista_firewall_status_3.ico", "seal"),
      h("div", {}, h("h3", {}, title), h("p", {}, text), data.signer && h("p", { class: "muted" }, `Firmante afectado: ${data.signer}`))));
    return;
  }
  box.replaceChildren(h("div", { class: "verdict" }, icon("vista_firewall_status_1.ico", "seal"),
    h("div", {},
      h("h3", {}, `Íntegro y firmado por ${data.signers.length} personas`),
      h("ul", { class: "env-signers" }, data.signers.map((s) =>
        h("li", {}, h("span", { class: "dot on" }),
          h("span", {}, s.name, h("small", {}, ` · ${s.email}`)),
          timestampRow({}, s.timestamp)))),
      h("dl", { class: "kv", style: "margin-top:8px" },
        h("dt", {}, "Documento"), h("dd", {}, data.fileName),
        h("dt", {}, "Completado"), h("dd", {}, fmtDate(data.completedAt)),
        h("dt", {}, "Sello del sobre"), h("dd", {}, timestampRow({}, data.timestamp))))));
}

/* ========================= Claves ========================= */
async function loadKeys() {
  const { data } = await api("/keys", { method: "GET" });
  $("#keys-list").replaceChildren(...data.keys.map((k) =>
    h("div", { class: "keycard" },
      icon("wallet.png"),
      h("div", {}, h("code", {}, k.kid), " ", k.kid === state.activeKid && h("span", { class: "badge" }, "activa"),
        h("div", { class: "item-sub" }, k.alg)),
      h("button", { class: "aero-btn", onclick: async () => { await navigator.clipboard.writeText(k.publicKeyPem); toast("Clave pública copiada"); } }, "Copiar PEM"))));
}

/* ========================= Gadgets ========================= */
const state = { ai: null, activeKid: null };

async function loadStatus() {
  const { data } = await api("/status", { method: "GET" });
  state.ai = data.ai;
  state.activeKid = data.activeKid;
  state.maxFileBytes = data.maxFileBytes;
  state.mail = data.mail;
  $("#status-key").textContent = `Clave activa: ${data.activeKid}`;
  const g = $("#ai-gadget");
  if (!data.ai) {
    g.replaceChildren(h("span", { class: "light", style: "color:#ff8a80;background:#ff8a80" }), "Sin IA configurada");
    $("#status-ai").textContent = "IA: no configurada";
    return;
  }
  const local = data.ai.local;
  g.replaceChildren(
    h("div", {}, h("span", { class: "light", style: `color:${local ? "#7dffa0" : "#8fc3ff"};background:currentColor` }), local ? "Local · gratis" : "Nube · de pago"),
    h("div", { class: "ai-model" }, data.ai.model),
    h("div", { style: "color:#9fc0d6;font-size:12px" }, local ? "Los documentos no salen de este equipo" : "Los documentos se envían al proveedor"));
  $("#status-ai").textContent = `IA: ${data.ai.provider} · ${data.ai.model}`;
}

function tickClock() {
  const d = new Date();
  const s = d.getSeconds(), m = d.getMinutes() + s / 60, hr = (d.getHours() % 12) + m / 60;
  $("#hand-s").style.transform = `rotate(${s * 6}deg)`;
  $("#hand-m").style.transform = `rotate(${m * 6}deg)`;
  $("#hand-h").style.transform = `rotate(${hr * 30}deg)`;
}

function spawnBubbles() {
  const box = $(".bubbles");
  for (let i = 0; i < 14; i++) {
    const size = 14 + Math.random() * 46;
    box.append(h("span", {
      class: "bubble",
      style: `left:${Math.random() * 100}%;width:${size}px;height:${size}px;animation-duration:${14 + Math.random() * 16}s;animation-delay:${-Math.random() * 20}s`,
    }));
  }
}

function setupOpaque() {
  const box = $("#opt-opaque");
  try { box.checked = localStorage.getItem("lacre.opaque") === "1"; } catch {}
  const apply = () => document.documentElement.classList.toggle("opaque", box.checked);
  box.addEventListener("change", () => { apply(); try { localStorage.setItem("lacre.opaque", box.checked ? "1" : "0"); } catch {} });
  apply();
}

/* ========================= Arranque ========================= */
// El proyecto se llamaba «Sello»: copiamos una vez los datos guardados con ese prefijo
// (sobres creados, historial, preferencias) al nuevo, sin borrar los antiguos.
function migrateStorage() {
  try {
    if (localStorage.getItem("lacre.migrated")) return;
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k?.startsWith("sello.")) {
        const nk = "lacre." + k.slice(6);
        if (localStorage.getItem(nk) === null) localStorage.setItem(nk, localStorage.getItem(k));
      }
    }
    localStorage.setItem("lacre.migrated", "1");
  } catch {}
}

migrateStorage();
spawnBubbles();
tickClock();
setInterval(tickClock, 1000);
setupOpaque();
renderHistory();
loadStatus().catch(() => ($("#ai-gadget").textContent = "Servidor no disponible"));
window.addEventListener("hashchange", () => {
  const m = location.hash.match(/^#firmar=([\w.-]+)$/);
  if (m) openSignerLink(m[1]);
});
const invite = location.hash.match(/^#firmar=([\w.-]+)$/);
if (invite) {
  openSignerLink(invite[1]);
} else {
  let initial = "sign";
  try { initial = localStorage.getItem("lacre.view") ?? "sign"; } catch {}
  showView(VIEW_NAMES[initial] && initial !== "signer" ? initial : "sign");
}
