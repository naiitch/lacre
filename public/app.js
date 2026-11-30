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
  sign: "Firmar", templates: "Plantillas", envelopes: "Sobres", verify: "Verificar", compare: "Comparar", qr: "QR",
  notifications: "Notificaciones", audit: "Auditoría", keys: "Claves", settings: "Ajustes",
  about: "Cómo funciona", signer: "Invitación de firma",
};

// Historial propio de secciones para las flechas ‹ ›.
const nav = { stack: [], pos: -1 };
function updateNavButtons() {
  $("#nav-back").disabled = nav.pos <= 0;
  $("#nav-forward").disabled = nav.pos >= nav.stack.length - 1;
}
$("#nav-back").addEventListener("click", () => { if (nav.pos > 0) showView(nav.stack[--nav.pos], { record: false }); });
$("#nav-forward").addEventListener("click", () => { if (nav.pos < nav.stack.length - 1) showView(nav.stack[++nav.pos], { record: false }); });

function showView(name, { record = true } = {}) {
  if (record && nav.stack[nav.pos] !== name) {
    nav.stack = nav.stack.slice(0, nav.pos + 1).concat(name); // ir a otra sección borra el "adelante"
    nav.pos = nav.stack.length - 1;
  }
  updateNavButtons();
  for (const btn of $$(".nav-item")) {
    const on = btn.dataset.view === name;
    btn.classList.toggle("is-active", on);
    if (on) btn.setAttribute("aria-current", "page");
    else btn.removeAttribute("aria-current");
  }
  for (const v of $$(".view")) v.hidden = v.dataset.view !== name;
  $("#main").scrollTop = 0; // cada sección empieza arriba, sin heredar el desplazamiento de la anterior
  $("#crumb").textContent = VIEW_NAMES[name];
  if (name === "keys") loadKeys();
  if (name === "envelopes") loadEnvelopes();
  if (name === "audit") { loadAudit(); checkAudit(); loadAutoAnchor(); }
  if (name === "templates") loadTemplates();
  if (name === "qr") loadQr();
  if (name === "notifications") loadNotifications();
  if (name === "settings") loadSettings();
  if (name !== "signer") try { localStorage.setItem("lacre.view", name); } catch {}
}
for (const btn of $$(".nav-item")) btn.addEventListener("click", () => { showView(btn.dataset.view); $("#main").focus({ preventScroll: true }); });

// Teclado: flechas para recorrer el menú (arriba/abajo; izquierda/derecha cuando es una fila en móvil).
$(".navpane").addEventListener("keydown", (e) => {
  const items = $$(".nav-item");
  const i = items.indexOf(document.activeElement);
  if (i < 0) return;
  const next = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1, Home: 0, End: items.length - 1 }[e.key];
  if (next === undefined) return;
  e.preventDefault();
  items[(next + items.length) % items.length].focus();
});
// Alt + ← / → como las flechas de la barra; Ctrl + O abre un PDF para firmar.
document.addEventListener("keydown", (e) => {
  if (e.altKey && e.key === "ArrowLeft") { e.preventDefault(); $("#nav-back").click(); }
  if (e.altKey && e.key === "ArrowRight") { e.preventDefault(); $("#nav-forward").click(); }
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "o") { e.preventDefault(); showView("sign"); resetSign(); $("#sign-file").click(); }
});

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
  $("#progress-hint").textContent = "analizando el documento; puede tardar unos minutos";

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
    h("div", { class: "alert" }, icon("info.svg"),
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
    out.replaceChildren(h("div", { class: "alert" }, icon("info.svg"),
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
    out.replaceChildren(h("div", { class: "alert" }, icon("aviso.svg"),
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
    nodes.push(h("div", { class: "alert danger", role: "alert" }, icon("aviso.svg"),
      h("div", {}, h("h3", {}, "Posible manipulación: el documento contiene instrucciones dirigidas a una IA"),
        h("p", {}, "La IA no las ha obedecido. Revisa por qué están ahí; pueden estar ocultas (texto blanco o diminuto)."),
        a.suspiciousContent.map((s) => h("blockquote", {}, s)))));
  }
  if (unverified.size) {
    nodes.push(h("div", { class: "alert" }, icon("info.svg"),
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

      data.text?.source === "ocr" && h("span", { class: "chip ocr", title: "El PDF es una imagen escaneada: el texto se ha reconocido con OCR en este equipo" },
        "Documento escaneado"))));
  if (data.text?.skippedPages) {
    nodes.splice(nodes.length - 1, 0, h("div", { class: "alert" }, icon("info.svg"),
      h("div", {}, h("h3", {}, `${data.text.skippedPages} página(s) sin analizar`),
        h("p", {}, "El documento es demasiado largo para analizarlo entero. Revisa esas páginas a mano."))));
  }
  if (data.text?.source === "ocr" && (data.text.confidence ?? 100) < 70) {
    nodes.splice(nodes.length - 1, 0, h("div", { class: "alert" }, icon("aviso.svg"),
      h("div", {}, h("h3", {}, "Escaneado de baja calidad"),
        h("p", {}, "El texto no se ha podido leer con claridad: los datos extraídos pueden tener errores."))));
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
    panel("Partes", "persona.svg", a.parties, (p) => h("div", { class: "item" }, h("div", { class: "item-main" }, p.name), h("div", { class: "item-sub" }, p.role), quote(p.quote))),
    panel("Importes", "importe.svg", a.amounts, (m) => h("div", { class: "item" }, h("div", { class: "item-main" }, `${m.value} ${m.value.includes(m.currency) ? "" : m.currency}`), h("div", { class: "item-sub" }, m.concept), quote(m.quote))),
    panel("Fechas", "reloj.svg", a.dates, (d) => h("div", { class: "item" }, h("div", { class: "item-main" }, d.date), h("div", { class: "item-sub" }, d.meaning), quote(d.quote))),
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
      ? h("span", { class: "ts ok" }, `✓ ${fmtDateSec(r.timestamp.genTime)}, certificada`)
      : h("span", { class: "ts none" }, "Sin certificar (no se pudo contactar con la autoridad)");
  }
  if (check === null) return h("span", { class: "ts none" }, "Sin certificar");
  if (!check.valid) {
    const why = { sello_no_corresponde: "no corresponde a esta firma", firma_tsa_invalida: "la firma de la autoridad no es válida", sello_mal_formado: "está dañado" };
    return h("span", { class: "ts bad" }, `⚠ La certificación de la hora ${why[check.reason] ?? "no es válida"}`);
  }
  return h("span", { class: `ts ${check.trusted ? "ok" : "warn"}` },
    `${check.trusted ? "✓" : "⚠"} ${fmtDateSec(check.genTime)}, ${check.trusted ? "certificada" : "certificada por una autoridad no reconocida"}`,
    check.clockSkew && h("small", {}, "La hora registrada y la certificada no coinciden"));
}
const fmtDateSec = (iso) => new Date(iso).toLocaleString("es-ES", { dateStyle: "long", timeStyle: "medium" });

function receiptDetails(r, check) {
  return h("dl", { class: "kv" },
    h("dt", {}, "Documento"), h("dd", {}, r.fileName),
    h("dt", {}, "Tamaño"), h("dd", {}, fmtBytes(r.size)),
    h("dt", {}, "Firmado"), h("dd", {}, fmtDate(r.signedAt)),
    h("dt", {}, "Hora"), h("dd", {}, timestampRow(r, check)),
    h("dt", {}, ""), h("dd", {}, techDetails([
      ["Huella SHA-256", r.documentHash],
      ["Clave", r.kid],
      ["Algoritmo", `${r.alg} sobre ${r.hashAlg}`],
      ["Autoridad de sellado", check?.tsaName ?? (r.timestamp ? tsaHost(r.timestamp.tsa) : "—")],
    ])));
}

/** Datos técnicos plegados: disponibles, pero sin estorbar al uso normal. */
function techDetails(rows) {
  return h("details", { class: "tech" }, h("summary", {}, "Detalles técnicos"),
    h("dl", { class: "kv" }, rows.flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, h("code", {}, v))])));
}

function renderReceipt(r) {
  $("#receipt").replaceChildren(
    icon("escudo-ok.svg", "seal"),
    h("div", {}, h("h3", {}, "Documento firmado"), receiptDetails(r)));
}

$("#btn-receipt-qr").addEventListener("click", () => {
  qrState.pending = sign.receipt.documentHash;
  showView("qr");
});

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
    icon("correo.svg"),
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
    list.replaceChildren(h("div", { class: "empty" }, icon("firmantes.svg"),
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
        icon(data.complete ? "escudo-ok.svg" : "firmantes.svg"),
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
          icon("correo.svg"), state.mail ? "Recordar a quien falta" : "Renovar enlaces pendientes"),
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
    body.replaceChildren(h("div", { class: "verdict invalid" }, icon("escudo-error.svg", "seal"),
      h("div", {}, h("h3", {}, "Enlace no válido"), h("p", {}, data.message ?? "Pide a quien te lo envió un enlace nuevo."))));
    return;
  }
  const others = h("ul", { class: "env-signers" }, data.signers.map((s) =>
    h("li", {}, h("span", { class: `dot ${s.signed ? "on" : ""}` }), h("span", {}, s.name), h("span", { class: "muted" }, s.signed ? "ha firmado" : "pendiente"))));
  const docCard = h("div", { class: "filecard" }, icon("documento.svg"),
    h("div", { class: "filecard-text" }, h("strong", {}, data.fileName), h("span", {}, fmtBytes(data.size)), h("code", { class: "hash" }, `SHA-256 ${data.documentHash}`)),
    h("a", { class: "aero-btn", href: `/envelopes/sign/${encodeURIComponent(token)}/pdf`, target: "_blank", rel: "noopener" }, "Abrir PDF"));

  if (data.me.signedAt) {
    body.replaceChildren(docCard,
      h("div", { class: "receipt", style: "margin-top:14px" }, icon("escudo-ok.svg", "seal"),
        h("div", {}, h("h3", {}, "Ya has firmado"), h("p", {}, `${data.me.name} · ${fmtDateSec(data.me.signedAt)}`))),
      h("h3", { class: "sub-title" }, "Firmantes"), others);
    return;
  }

  const nameInput = h("input", { type: "text", class: "aero-input", autocomplete: "name", placeholder: data.me.name });
  const consent = h("input", { type: "checkbox" });
  const btn = h("button", { class: "aero-btn primary", disabled: true }, icon("escudo.svg"), "Firmar");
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
    ? list.map((i) => h("li", { title: i.name }, h("span", {}, i.name), h("time", { datetime: i.at }, fmtDate(i.at))))
    : [h("li", { class: "muted" }, "Aún no has firmado ningún documento en este equipo.")]));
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
      icon("escudo-ok.svg", "seal"),
      h("div", {}, h("h3", {}, "Documento íntegro y firmado"), receiptDetails(ver.receipt, data.timestamp))));
  } else {
    const [title, text] = REASONS[data.reason] ?? ["No se pudo verificar", data.message ?? ""];
    box.replaceChildren(h("div", { class: "verdict invalid" },
      icon("escudo-error.svg", "seal"),
      h("div", {}, h("h3", {}, title), h("p", {}, text))));
  }
});

/* ========================= Auditoría ========================= */
const EVENT_LABELS = {
  service_start: ["Lacre se puso en marcha", "equipo.svg"],
  sign: ["Firma", "documento.svg"],
  verify: ["Verificación", "escudo.svg"],
  analyze: ["Revisión con IA", "analizar.svg"],
  anchor: ["Certificación", "reloj.svg"],
  envelope_create: ["Sobre creado", "correo.svg"],
  envelope_sign: ["Firma en un sobre", "firmantes.svg"],
  envelope_complete: ["Sobre completado", "escudo-ok.svg"],
  envelope_invite: ["Invitación enviada", "correo.svg"],
  envelope_notify: ["Recibo enviado", "correo.svg"],
};
const CHAIN_FAILURES = {
  linea_ilegible: "un registro está dañado",
  secuencia_rota: "falta un registro o se ha añadido uno",
  enlace_roto: "se ha cambiado el orden de los registros",
  hash_incorrecto: "se ha modificado el contenido de un registro",
  clave_desconocida: "hay un registro que no ha creado Lacre",
  firma_invalida: "hay un registro falsificado",
  anclaje_invalido: "una certificación no corresponde con el registro",
};

function eventDetail(e) {
  const d = e.data;
  switch (e.event) {
    case "sign": return `${d.fileName}${d.tsa ? " · hora certificada" : ""}`;
    case "verify": return d.result === "valido" ? "Documento íntegro" : "Documento no válido";
    case "analyze": return d.status === "ok" ? "Completada" : "No se pudo completar";
    case "anchor": return `Registro certificado hasta la operación nº ${d.headSeq}`;
    case "envelope_create": return `${d.fileName} · ${d.signers} firmantes`;
    case "envelope_sign": return d.signer;
    case "envelope_complete": return "Han firmado todas las personas";
    case "envelope_invite": return `${d.reminder ? "Recordatorio" : "Invitación"} a ${d.to}${d.ok ? "" : " · no se pudo enviar"}`;
    case "envelope_notify": return `A ${d.sent} persona(s)${d.failed ? ` · ${d.failed} sin entregar` : ""}`;
    default: return "";
  }
}

const fmtShort = (iso) => new Date(iso).toLocaleString("es-ES", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" });

const MONTHS = ["enero", "febrero", "marzo", "abril", "mayo", "junio", "julio", "agosto", "septiembre", "octubre", "noviembre", "diciembre"];
const auditState = { all: [], receiptIds: new Set() };

async function loadAudit() {
  const [{ ok, data }, rec] = await Promise.all([api("/audit?limit=500", { method: "GET" }), api("/receipts", { method: "GET" })]);
  if (!ok) return $("#audit-rows").replaceChildren(h("tr", {}, h("td", { colspan: 5 }, data.message ?? "No disponible")));
  auditState.all = data.entries;
  auditState.receiptIds = new Set((rec.data.receipts ?? []).map((r) => r.id));
  // Años presentes en el registro; meses y días fijos.
  const years = [...new Set(data.entries.map((e) => new Date(e.at).getFullYear()))].sort((x, y) => y - x);
  fillSelect($("#audit-year"), years.map((y) => [y, y]));
  fillSelect($("#audit-month"), MONTHS.map((m, i) => [i + 1, m[0].toUpperCase() + m.slice(1)]));
  fillSelect($("#audit-day"), Array.from({ length: 31 }, (_, i) => [i + 1, i + 1]));
  renderAudit();
}

function fillSelect(sel, options) {
  const current = sel.value;
  sel.replaceChildren(h("option", { value: "" }, "Todos"), ...options.map(([v, t]) => h("option", { value: v }, t)));
  sel.value = options.some(([v]) => String(v) === current) ? current : "";
}

/** Identificador del recibo de una operación, si existe (firma individual o sobre completo). */
function receiptIdOf(e) {
  const id = e.event === "sign" ? e.data.documentHash : e.event === "envelope_complete" ? `env-${e.data.envelopeId}` : null;
  return id && auditState.receiptIds.has(id) ? id : null;
}

function renderAudit() {
  const q = $("#audit-q").value.trim().toLowerCase();
  const [y, m, d] = ["#audit-year", "#audit-month", "#audit-day"].map((sel) => Number($(sel).value) || 0);
  const rows = auditState.all.filter((e) => {
    const t = new Date(e.at);
    if (y && t.getFullYear() !== y) return false;
    if (m && t.getMonth() + 1 !== m) return false;
    if (d && t.getDate() !== d) return false;
    if (!q) return true;
    const [label] = EVENT_LABELS[e.event] ?? [e.event];
    return `${label} ${eventDetail(e)} ${fmtDate(e.at)}`.toLowerCase().includes(q);
  });
  $("#audit-count").textContent = rows.length === auditState.all.length
    ? `${rows.length} operaciones`
    : `${rows.length} de ${auditState.all.length} operaciones`;
  $("#audit-rows").replaceChildren(...(rows.length ? rows.map((e) => {
    const [label, ico] = EVENT_LABELS[e.event] ?? [e.event, "info.svg"];
    const rid = receiptIdOf(e);
    return h("tr", { title: `Huella del registro: ${e.hash}` },
      h("td", { class: "num" }, e.seq),
      h("td", {}, h("time", { datetime: e.at, title: fmtDateSec(e.at) }, fmtShort(e.at))),
      h("td", {}, h("span", { class: "evt" }, icon(ico), label)),
      h("td", {}, eventDetail(e)),
      h("td", { class: "row-actions" }, rid && h("button", { class: "link-btn", onclick: () => downloadReceipt(rid) }, "Descargar recibo")));
  }) : [h("tr", {}, h("td", { colspan: 5, class: "muted" }, "No hay operaciones con estos filtros."))]));
}
for (const id of ["#audit-q", "#audit-year", "#audit-month", "#audit-day"]) $(id).addEventListener("input", renderAudit);
$("#audit-clear").addEventListener("click", () => {
  for (const id of ["#audit-q", "#audit-year", "#audit-month", "#audit-day"]) $(id).value = "";
  renderAudit();
});

async function downloadReceipt(id) {
  const { ok, data } = await api(`/receipts/${encodeURIComponent(id)}`, { method: "GET" });
  if (!ok) return toast("No se encuentra el recibo");
  const base = String(data.fileName).replace(/\.pdf$/i, "");
  downloadJson(data, `${base}.${data.type === "envelope" ? "recibo-conjunto" : "recibo"}.json`);
}

/** Pinta el estado en la franja superior: icono pequeño, una frase y una explicación. */
function setAuditStatus(kind, title, text, techRows) {
  $(".status-strip").dataset.state = kind; // ok | bad | busy
  $("#audit-health").replaceChildren(
    icon(kind === "bad" ? "escudo-error.svg" : "escudo-ok.svg", "status-icon"),
    h("div", {}, h("h3", {}, title), h("p", {}, text), techRows && techDetails(techRows)));
}

async function checkAudit() {
  setAuditStatus("busy", "Comprobando el registro…", "Un momento.");
  const [{ data }, { data: auto }] = await Promise.all([api("/audit/verify", { method: "GET" }), api("/audit/auto", { method: "GET" })]);
  // El historial puede parecer coherente y aun así faltarle el final: eso solo lo delatan los justificantes externos.
  const missing = auto?.proofs?.problems ?? [];
  if (data.valid && missing.length) {
    const firstSeq = Math.min(...missing.map((m) => m.seq ?? Infinity));
    return setAuditStatus("bad", "Faltan operaciones recientes",
      `Un justificante guardado fuera demuestra que existía la operación nº ${firstSeq} y ya no está o ha cambiado: alguien ha borrado o alterado el final del registro.`);
  }
  if (!data.valid) {
    return setAuditStatus("bad", "El registro ha sido alterado",
      `A partir de la operación nº ${data.brokenAt} no es fiable: ${CHAIN_FAILURES[data.reason] ?? data.reason}.`);
  }
  setAuditStatus("ok", "Registro intacto",
    `${data.entries} operaciones registradas. Nadie ha modificado ni borrado ninguna.`,
    [["Última huella", data.headHash], ["Certificaciones", String(data.anchors)]]);
}

$("#btn-audit-verify").addEventListener("click", () => { checkAudit(); loadAutoAnchor(); });

const ago = (iso) => {
  const min = Math.round((Date.now() - Date.parse(iso)) / 60_000);
  return min < 1 ? "hace un momento" : min < 60 ? `hace ${min} min` : min < 1440 ? `hace ${Math.round(min / 60)} h` : `hace ${Math.round(min / 1440)} días`;
};

/** Datos de la certificación automática, en una sola línea de hechos. */
async function loadAutoAnchor() {
  const box = $("#audit-auto");
  const { ok, data } = await api("/audit/auto", { method: "GET" });
  if (!ok || !data.enabled) return box.replaceChildren();
  const c = data.config;
  const when = [
    c.everyMinutes > 0 && (c.everyMinutes === 60 ? "cada hora" : `cada ${c.everyMinutes} min`),
    c.everyEvents > 0 && `cada ${c.everyEvents} operaciones`,
    c.onEnvelopeComplete && "al completar un sobre",
  ].filter(Boolean);
  const p = data.proofs;
  const fact = (cls, text, title) => h("li", { class: cls, title }, text);
  box.replaceChildren(...[
    fact("", data.lastAnchorAt ? `Última certificación ${ago(data.lastAnchorAt)}` : "Aún sin certificar"),
    when.length && fact("", `Automática: ${when.join(", ")}`),
    data.pendingEvents > 0 && fact("", `${data.pendingEvents} ${data.pendingEvents === 1 ? "operación pendiente" : "operaciones pendientes"} de certificar`),
    !c.proofsDir
      ? fact("warn", "Los justificantes no se guardan fuera del equipo", "Configura AUDIT_ANCHOR_DIR para protegerte también de que borren el final del registro")
      : p?.problems.length
        ? fact("bad", `${p.problems.length} de ${p.total} justificantes no coinciden`)
        : fact("ok", `${p?.total ?? 0} ${p?.total === 1 ? "justificante guardado" : "justificantes guardados"} fuera del equipo`, c.proofsDir),
    data.lastError && fact("warn", "La última certificación falló; se reintentará", data.lastError),
  ].filter(Boolean)); // sin filtrar, replaceChildren pinta «undefined»/«false» como texto
}

$("#btn-audit-anchor").addEventListener("click", async () => {
  const btn = $("#btn-audit-anchor");
  btn.disabled = true;
  const res = await fetch("/audit/anchor", { method: "POST" });
  const data = await res.json().catch(() => ({}));
  btn.disabled = false;
  if (!res.ok) return toast(data.message ?? "No se pudo certificar el registro");
  downloadJson(data, `justificante-auditoria-${data.seq}.json`);
  toast("Registro certificado. Guarda el justificante fuera de este equipo.");
  loadAudit();
  checkAudit();
  loadAutoAnchor();
});

$("#audit-proof-file").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  let proof;
  try { proof = JSON.parse(await file.text()); } catch { return toast("Ese archivo no es un justificante válido"); }
  const res = await fetch("/audit/check-proof", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(proof) });
  const data = await res.json();
  const date = proof.timestamp?.genTime ? ` (certificado ${fmtDateSec(proof.timestamp.genTime)})` : "";
  if (data.status === "presente") setAuditStatus("ok", "El justificante coincide", `El registro sigue conteniendo todo lo certificado${date}.`);
  else if (data.status === "ausente") setAuditStatus("bad", "Faltan operaciones", `La operación nº ${proof.seq} certificada${date} ya no está en el registro: alguien ha borrado el final.`);
  else if (data.status === "distinta") setAuditStatus("bad", "El registro ha cambiado", `La operación nº ${proof.seq} es distinta de la certificada${date}.`);
  else toast(data.message ?? "Ese archivo no es un justificante válido");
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
    box.replaceChildren(h("div", { class: "verdict invalid" }, icon("escudo-error.svg", "seal"),
      h("div", {}, h("h3", {}, title), h("p", {}, text), data.signer && h("p", { class: "muted" }, `Firmante afectado: ${data.signer}`))));
    return;
  }
  box.replaceChildren(h("div", { class: "verdict" }, icon("escudo-ok.svg", "seal"),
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
      icon("llave.svg"),
      h("div", {}, h("code", {}, k.kid), " ", k.kid === state.activeKid && h("span", { class: "badge" }, "activa"),
        h("div", { class: "item-sub" }, k.alg)),
      h("button", { class: "aero-btn", onclick: async () => { await navigator.clipboard.writeText(k.publicKeyPem); toast("Clave pública copiada"); } }, "Copiar PEM"))));
}

/* ========================= Estado del servidor ========================= */
const state = { ai: null, activeKid: null };

async function loadStatus() {
  const { data } = await api("/status", { method: "GET" });
  Object.assign(state, { ai: data.ai, activeKid: data.activeKid, maxFileBytes: data.maxFileBytes, mail: data.mail });
  setUnread(data.unreadNotifications ?? 0);
  const ai = data.ai ? `${data.ai.provider} · ${data.ai.model} (${data.ai.local ? "en este equipo" : "en la nube"})` : "sin configurar";
  const mail = { smtp: "SMTP", outbox: "modo de prueba (carpeta outbox/)" }[data.mail] ?? "sin configurar";
  $("#tech-status").replaceChildren(
    ...[["Motor de análisis", ai], ["Clave activa", data.activeKid], ["Correo", mail]].flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
}

/* ========================= Notificaciones ========================= */
const NOTIF_ICONS = {
  envelope_received: "firmantes.svg", envelope_signed: "escudo.svg", envelope_completed: "escudo-ok.svg",
  reminder: "reloj.svg", delivery_failed: "aviso.svg",
};

function setUnread(n) {
  const badge = $("#nav-unread");
  badge.hidden = !n;
  badge.textContent = n > 99 ? "99+" : String(n);
  badge.setAttribute("aria-label", `${n} sin leer`);
}

const dayDiff = (isoDate) => Math.round((Date.parse(`${isoDate}T00:00:00`) - new Date().setHours(0, 0, 0, 0)) / 86_400_000);
const fmtDay = (isoDate) => new Date(`${isoDate}T00:00:00`).toLocaleDateString("es-ES", { dateStyle: "long" });

async function loadNotifications() {
  const { ok, data } = await api("/notifications", { method: "GET" });
  if (!ok) return;
  setUnread(data.unread);
  const reminders = data.items.filter((n) => n.type === "reminder").sort((a, b) => a.dueAt.localeCompare(b.dueAt));
  const others = data.items.filter((n) => n.type !== "reminder");
  const item = (n) => {
    const when = n.dueAt
      ? (() => { const d = dayDiff(n.dueAt); return `${fmtDay(n.dueAt)} · ${d === 0 ? "hoy" : d > 0 ? `en ${d} día${d === 1 ? "" : "s"}` : `hace ${-d} día${d === -1 ? "" : "s"}`}`; })()
      : `${ago(n.createdAt)}`;
    const urgent = n.dueAt && dayDiff(n.dueAt) <= 7 && dayDiff(n.dueAt) >= 0;
    return h("li", { class: `notif ${n.read ? "" : "unread"} ${urgent ? "urgent" : ""}` },
      icon(NOTIF_ICONS[n.type] ?? "info.svg", "notif-icon"),
      h("div", { class: "notif-text" }, h("strong", {}, n.title), h("span", {}, n.body), h("time", {}, when)),
      h("div", { class: "notif-actions" },
        n.link && h("button", { class: "aero-btn small", onclick: async () => { await markRead([n.id]); location.hash = n.link; } }, n.type === "envelope_received" ? "Firmar" : "Abrir"),
        !n.read && h("button", { class: "link-btn", onclick: async () => { await markRead([n.id]); loadNotifications(); } }, "Marcar como leída"),
        h("button", { class: "icon-btn subtle", "aria-label": "Borrar aviso", title: "Borrar", onclick: async () => {
          await fetch(`/notifications/${encodeURIComponent(n.id)}`, { method: "DELETE" });
          loadNotifications();
        } }, "✕")));
  };
  const empty = (text) => h("li", { class: "notif empty-line" }, text);
  $("#notif-reminders").replaceChildren(...(reminders.length ? reminders.map(item) : [empty("No hay fechas próximas. Aparecerán al revisar documentos con plazos.")]));
  $("#notif-items").replaceChildren(...(others.length ? others.map(item) : [empty("No tienes avisos.")]));
}

async function markRead(ids) {
  const res = await fetch("/notifications/read", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(ids ? { ids } : {}) });
  setUnread((await res.json()).unread);
}
$("#notif-read-all").addEventListener("click", async () => { await markRead(); loadNotifications(); });

/* ========================= Ajustes ========================= */
const PREFS_KEY = "lacre.prefs";
function loadPrefs() {
  try { return { font: "normal", contrast: "normal", theme: "auto", ...JSON.parse(localStorage.getItem(PREFS_KEY) ?? "{}") }; }
  catch { return { font: "normal", contrast: "normal", theme: "auto" }; }
}
const darkQuery = matchMedia("(prefers-color-scheme: dark)");
function applyPrefs(p) {
  const root = document.documentElement;
  root.dataset.font = p.font;
  root.dataset.contrast = p.contrast;
  // «Como el sistema» se resuelve aquí: el CSS solo mira data-mode.
  root.dataset.mode = p.theme === "auto" ? (darkQuery.matches ? "dark" : "light") : p.theme;
}
darkQuery.addEventListener("change", () => applyPrefs(loadPrefs()));
for (const name of ["font", "contrast", "theme"]) {
  for (const r of $$(`input[name="${name}"]`)) {
    r.addEventListener("change", () => {
      const p = { ...loadPrefs(), [name]: r.value };
      try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch {}
      applyPrefs(p);
    });
  }
}

async function loadSettings() {
  const p = loadPrefs();
  for (const name of ["font", "contrast", "theme"]) $(`input[name="${name}"][value="${p[name]}"]`).checked = true;

  const [{ data }, { data: models }] = await Promise.all([api("/settings", { method: "GET" }), api("/settings/ollama-models", { method: "GET" })]);
  const ai = data.ai;
  $(`input[name="provider"][value="${ai.provider}"]`).checked = true;
  const sel = $("#ai-ollama-model");
  const names = models.models.map((m) => m.name);
  if (ai.provider === "ollama" && !names.includes(ai.model)) names.unshift(ai.model);
  sel.replaceChildren(...names.map((n) => h("option", { value: n }, n)));
  if (ai.provider === "ollama") sel.value = ai.model;
  $("#ai-ollama-note").textContent = models.available
    ? "Para instalar otro modelo: ollama pull <nombre>. Con más memoria (32 GB) puedes usar modelos mayores y más precisos."
    : "No se encuentra Ollama en este equipo. Instálalo desde ollama.com para usar la revisión local.";
  $("#ai-anthropic-model").value = ai.provider === "anthropic" ? ai.model : "claude-opus-5-5";
  $("#ai-openai-url").value = ai.provider === "openai" ? ai.baseUrl : "https://api.openai.com/v1";
  $("#ai-openai-model").value = ai.provider === "openai" ? ai.model : "";
  for (const id of ["#ai-anthropic-key", "#ai-openai-key"]) $(id).value = "";
  const hint = ai.apiKeyHint ? `Guardada (${ai.apiKeyHint}). Déjala en blanco para mantenerla.` : "";
  $("#ai-anthropic-key").placeholder = ai.provider === "anthropic" && hint ? hint : "sk-ant-…";
  $("#ai-openai-key").placeholder = ai.provider === "openai" && hint ? hint : "sk-…";
  $("#me-email").value = data.myEmail ?? "";
  updateAiForm();
}

function updateAiForm() {
  const provider = $('input[name="provider"]:checked')?.value;
  for (const f of $$(".ai-fields")) f.hidden = f.dataset.for !== provider;
  $("#ai-external-warning").hidden = !provider || provider === "ollama";
}
for (const r of $$('input[name="provider"]')) r.addEventListener("change", updateAiForm);

async function saveSettings(patch) {
  const res = await fetch("/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(patch) });
  const data = await res.json();
  if (!res.ok) { toast(data.message ?? "No se pudieron guardar los ajustes"); return false; }
  toast("Ajustes guardados");
  loadStatus();
  return true;
}

$("#ai-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const provider = $('input[name="provider"]:checked').value;
  const ai = provider === "ollama" ? { provider, model: $("#ai-ollama-model").value }
    : provider === "anthropic" ? { provider, model: $("#ai-anthropic-model").value.trim() || "claude-opus-5-5", apiKey: $("#ai-anthropic-key").value.trim() || undefined }
    : { provider, baseUrl: $("#ai-openai-url").value.trim(), model: $("#ai-openai-model").value.trim(), apiKey: $("#ai-openai-key").value.trim() || undefined };
  if (provider === "openai" && !ai.model) return toast("Escribe el nombre del modelo");
  if (await saveSettings({ ai })) loadSettings();
});
$("#me-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  await saveSettings({ myEmail: $("#me-email").value.trim() });
});

/* ========================= Comparar ========================= */
const cmp = { a: null, b: null };
const updateCompareBtn = () => ($("#btn-compare").disabled = !(cmp.a && cmp.b));
for (const k of ["a", "b"]) {
  setupDrop($(`#cmp-${k}-drop`), $(`#cmp-${k}`), (file) => {
    if (!/\.pdf$/i.test(file.name) && file.type !== "application/pdf") return rejectDrop($(`#cmp-${k}-drop`), "Solo se pueden comparar PDF");
    cmp[k] = file;
    $(`#cmp-${k}-label`).textContent = file.name;
    $(`#cmp-${k}-drop`).classList.add("is-filled");
    $("#compare-result").replaceChildren();
    updateCompareBtn();
  });
}

$("#btn-compare").addEventListener("click", async () => {
  const btn = $("#btn-compare");
  btn.disabled = true;
  $("#compare-result").replaceChildren(h("div", { class: "progress-panel" }, h("div", { class: "aero-progress is-indeterminate" }, h("span")), h("p", { class: "progress-text" }, "Leyendo los dos documentos…")));
  const fd = new FormData();
  fd.append("file", cmp.a, cmp.a.name);
  fd.append("file", cmp.b, cmp.b.name);
  const res = await fetch("/compare", { method: "POST", body: fd });
  const data = await res.json();
  updateCompareBtn();
  const box = $("#compare-result");
  if (!res.ok) return box.replaceChildren(h("div", { class: "alert" }, icon("aviso.svg"), h("div", {}, h("h3", {}, "No se pudieron comparar"), h("p", {}, data.message ?? ""))));
  if (data.identical || data.sameText) {
    return box.replaceChildren(h("div", { class: "verdict" }, icon("escudo-ok.svg", "seal"),
      h("div", {}, h("h3", {}, data.identical ? "Son exactamente el mismo archivo" : "El texto es idéntico"),
        h("p", {}, data.identical ? "No hay ninguna diferencia." : "Los archivos son distintos (por ejemplo, se han vuelto a guardar), pero dicen exactamente lo mismo."))));
  }
  box.replaceChildren(
    h("div", { class: "cmp-summary" },
      h("span", { class: "chip added" }, `+ ${data.added} palabra${data.added === 1 ? "" : "s"} añadida${data.added === 1 ? "" : "s"}`),
      h("span", { class: "chip removed" }, `− ${data.removed} palabra${data.removed === 1 ? "" : "s"} quitada${data.removed === 1 ? "" : "s"}`),
      h("label", { class: "check small" }, h("input", { type: "checkbox", id: "cmp-only-changes", checked: true }), h("span", {}, "Mostrar solo los cambios")),
      h("div", { class: "cmp-report" },
        h("button", { class: "aero-btn", type: "button", "data-format": "pdf" }, icon("recibo.svg"), "Guardar como PDF"),
        h("button", { class: "aero-btn", type: "button", "data-format": "html" }, "Informe HTML"),
        h("button", { class: "aero-btn", type: "button", "data-format": "md" }, "Markdown"))),
    h("div", { class: "diff", id: "cmp-diff" }));
  const render = () => renderDiff(data.parts, $("#cmp-only-changes").checked);
  $("#cmp-only-changes").addEventListener("change", render);
  const [a, b] = [cmp.a, cmp.b];
  box.querySelectorAll("[data-format]").forEach((btn) => btn.addEventListener("click", () => exportCompareReport(btn.dataset.format, a, b, data)));
  render();
});

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Informe de una comparación: archivos con su huella, recuento y texto completo con los cambios. */
async function exportCompareReport(format, a, b, data) {
  const [ha, hb] = await Promise.all([sha256Hex(a), sha256Hex(b)]);
  const when = new Date().toLocaleString("es-ES");
  const base = `cambios-${b.name.replace(/\.pdf$/i, "")}`;
  if (format === "md") return saveBlob(new Blob([compareMarkdown(a, b, ha, hb, when, data)], { type: "text/markdown" }), `${base}.md`);
  const html = compareHtml(a, b, ha, hb, when, data);
  if (format === "html") return saveBlob(new Blob([html], { type: "text/html" }), `${base}.html`);
  // PDF: el diálogo de impresión del navegador («Guardar como PDF») conserva colores y tachados.
  const frame = h("iframe", { class: "visually-hidden", title: "Informe para imprimir" });
  frame.srcdoc = html.replace("<title>", `<title>${base} `);
  frame.addEventListener("load", () => {
    frame.contentWindow.print();
    setTimeout(() => frame.remove(), 60000);
  }, { once: true });
  document.body.append(frame);
}

function saveBlob(blob, name) {
  const link = h("a", { href: URL.createObjectURL(blob), download: name });
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function compareMarkdown(a, b, ha, hb, when, data) {
  // Escapa lo que Markdown interpretaría como formato dentro del texto del documento.
  const esc = (s) => s.replace(/([\\`*_~[\]#<>|])/g, "\\$1");
  const mark = (p) => {
    if (p.change === "same") return esc(p.text);
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(p.text); // las marcas no pueden empezar ni acabar en espacio
    return m[2] ? `${m[1]}${p.change === "added" ? `**${esc(m[2])}**` : `~~${esc(m[2])}~~`}${m[3]}` : p.text;
  };
  return `# Informe de cambios

Generado con Lacre el ${when}.

| | Versión anterior | Versión nueva |
|---|---|---|
| Archivo | ${esc(a.name)} | ${esc(b.name)} |
| SHA-256 | \`${ha}\` | \`${hb}\` |

${plural(data.added, "palabra")} añadida${data.added === 1 ? "" : "s"} (en **negrita**) y ${data.removed} quitada${data.removed === 1 ? "" : "s"} (~~tachadas~~). Texto completo de la versión nueva con los cambios marcados:

---

${data.parts.map(mark).join("").replace(/\n/g, "  \n")}
`;
}

function compareHtml(a, b, ha, hb, when, data) {
  const doc = document.implementation.createHTMLDocument("Informe de cambios");
  const el = (tag, text) => Object.assign(doc.createElement(tag), text == null ? {} : { textContent: text });
  const meta = el("meta"); meta.setAttribute("charset", "utf-8"); doc.head.prepend(meta);
  doc.head.append(el("style", `body{font:15px/1.6 system-ui,sans-serif;max-width:820px;margin:32px auto;padding:0 16px;color:#1b2430}
h1{font-size:22px}table{border-collapse:collapse;margin:12px 0}td,th{border:1px solid #ccd;padding:6px 10px;text-align:left;vertical-align:top}
code{font-size:12px;word-break:break-all}.diff{white-space:pre-wrap;border:1px solid #ccd;padding:16px;border-radius:6px}
ins{background:#d6f5d6;color:#0a5a0a;text-decoration:none}del{background:#fbd9d9;color:#8a1010}
@media print{body{margin:0;max-width:none}*{-webkit-print-color-adjust:exact;print-color-adjust:exact}}`));
  const row = (...cells) => { const tr = el("tr"); cells.forEach((c, i) => tr.append(el(i ? "td" : "th", c))); return tr; };
  const files = el("table");
  files.append(row("", "Versión anterior", "Versión nueva"), row("Archivo", a.name, b.name));
  const hashRow = row("SHA-256", "", ""); hashRow.children[1].replaceChildren(el("code", ha)); hashRow.children[2].replaceChildren(el("code", hb)); files.append(hashRow);
  const diff = el("div"); diff.className = "diff";
  for (const p of data.parts) diff.append(p.change === "added" ? el("ins", p.text) : p.change === "removed" ? el("del", p.text) : doc.createTextNode(p.text));
  doc.body.append(el("h1", "Informe de cambios"),
    el("p", `Generado con Lacre el ${when}.`), files,
    el("p", `${plural(data.added, "palabra")} añadida${data.added === 1 ? "" : "s"} (en verde) y ${data.removed} quitada${data.removed === 1 ? "" : "s"} (en rojo, tachadas). Texto completo de la versión nueva con los cambios marcados:`),
    diff);
  return "<!doctype html>" + doc.documentElement.outerHTML;
}

/** Texto con marcas: verde lo añadido, rojo tachado lo quitado. Opcionalmente recorta lo que no cambia. */
function renderDiff(parts, onlyChanges) {
  const CONTEXT = 140;
  const nodes = parts.map((p, i) => {
    if (p.change === "added") return h("ins", {}, p.text);
    if (p.change === "removed") return h("del", {}, p.text);
    if (!onlyChanges || p.text.length <= CONTEXT * 2) return p.text;
    const first = i === 0, last = i === parts.length - 1;
    const head = first ? "" : p.text.slice(0, CONTEXT);
    const tail = last ? "" : p.text.slice(-CONTEXT);
    return [head, h("span", { class: "gap", "aria-label": "Texto sin cambios omitido" }, " … "), tail];
  });
  $("#cmp-diff").replaceChildren(...nodes.flat());
}

/* ========================= QR ========================= */
const qrState = { pending: null };

async function loadQr() {
  const { data } = await api("/receipts", { method: "GET" });
  const list = data.receipts ?? [];
  const sel = $("#qr-select");
  if (!list.length) {
    sel.replaceChildren(h("option", { value: "" }, "Aún no hay documentos firmados"));
    sel.disabled = true;
    $("#qr-card").replaceChildren();
    return;
  }
  sel.disabled = false;
  sel.replaceChildren(...list.map((r) => h("option", { value: r.id }, `${r.fileName} · ${fmtDate(r.date)}${r.type === "envelope" ? " · varias personas" : ""}`)));
  if (qrState.pending && list.some((r) => r.id === qrState.pending)) sel.value = qrState.pending;
  qrState.pending = null;
  renderQr(list.find((r) => r.id === sel.value));
}
$("#qr-select").addEventListener("change", async () => {
  const { data } = await api("/receipts", { method: "GET" });
  renderQr((data.receipts ?? []).find((r) => r.id === $("#qr-select").value));
});

function renderQr(r) {
  if (!r) return $("#qr-card").replaceChildren();
  const url = `${location.origin}/#verificar=${r.id}`;
  const src = `/receipts/${encodeURIComponent(r.id)}/qr.svg`;
  $("#qr-card").replaceChildren(
    h("img", { class: "qr-img", src, alt: `Código QR para verificar ${r.fileName}`, width: 220, height: 220 }),
    h("div", { class: "qr-info" },
      h("h3", {}, r.fileName),
      h("p", { class: "muted" }, `Firmado ${fmtDate(r.date)}${r.signers ? ` por ${r.signers.join(", ")}` : ""}`),
      h("p", {}, "Al escanearlo se abre Lacre con el recibo cargado; solo falta subir el PDF."),
      h("code", { class: "qr-url" }, url),
      h("div", { class: "actions" },
        h("button", { class: "aero-btn primary", onclick: async () => {
          const blob = await (await fetch(src)).blob();
          const a = h("a", { href: URL.createObjectURL(blob), download: `qr-${r.fileName.replace(/\.pdf$/i, "")}.svg` });
          a.click();
          setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        } }, "Descargar QR"),
        h("button", { class: "aero-btn", onclick: async () => { await navigator.clipboard.writeText(url); toast("Enlace copiado"); } }, "Copiar enlace"),
        h("button", { class: "aero-btn", onclick: () => downloadReceipt(r.id) }, "Descargar recibo"))));
}

/** Enlace de un QR: abre Verificar con el recibo ya cargado. */
async function openVerifyFromQr(id) {
  showView("verify");
  const { ok, data } = await api(`/receipts/${encodeURIComponent(id)}`, { method: "GET" });
  if (!ok) return toast("Ese código QR no corresponde a ningún recibo de este equipo");
  setVerifyReceipt(data, `${String(data.fileName).replace(/\.pdf$/i, "")}.recibo.json`);
  $("#verify-from-qr").hidden = false;
}

/* ========================= Plantillas ========================= */
const tplState = { selected: null };

async function loadTemplates() {
  const { data } = await api("/templates", { method: "GET" });
  $("#tpl-list").replaceChildren(...data.templates.map((t) =>
    h("div", { class: `tpl-item ${tplState.selected === t.id ? "is-selected" : ""}` },
      h("button", { class: "tpl-open", onclick: () => openTemplate(t.id) },
        icon("plantilla.svg"),
        h("span", {}, h("strong", {}, t.title), h("small", {}, `${t.fields.length} datos que rellenar${t.own ? " · tuya" : ""}`))),
      t.own && h("button", { class: "icon-btn subtle", "aria-label": `Borrar la plantilla ${t.title}`, title: "Borrar", onclick: async () => {
        if (!confirm(`¿Borrar la plantilla «${t.title}»?`)) return;
        await fetch(`/templates/${encodeURIComponent(t.id)}`, { method: "DELETE" });
        if (tplState.selected === t.id) { tplState.selected = null; $("#tpl-form").replaceChildren(h("p", { class: "muted" }, "Elige una plantilla para rellenarla.")); }
        loadTemplates();
      } }, "✕"))));
}

async function openTemplate(id) {
  tplState.selected = id;
  loadTemplates();
  const { ok, data } = await api(`/templates/${encodeURIComponent(id)}`, { method: "GET" });
  if (!ok) return toast(data.message ?? "No se pudo abrir la plantilla");
  const inputs = data.info.fields.map((f) => h("label", { class: "field" }, h("span", {}, f), h("input", { class: "aero-input", name: f, required: true, autocomplete: "off" })));
  const form = h("form", { class: "tpl-fields" }, h("h3", {}, data.info.title), ...inputs,
    h("div", { class: "actions" },
      h("button", { class: "aero-btn primary", type: "submit", value: "sign" }, icon("escudo.svg"), "Generar y firmar"),
      h("button", { class: "aero-btn", type: "submit", value: "download" }, "Descargar PDF")));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const values = Object.fromEntries(inputs.map((l) => { const i = $("input", l); return [i.name, i.value]; }));
    const res = await fetch(`/templates/${encodeURIComponent(id)}/render`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ values }) });
    if (!res.ok) return toast((await res.json()).message ?? "No se pudo generar el PDF");
    const file = new File([await res.blob()], `${data.info.title}.pdf`, { type: "application/pdf" });
    if (e.submitter?.value === "download") {
      const a = h("a", { href: URL.createObjectURL(file), download: file.name });
      a.click();
      return setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    }
    // Pasa el PDF generado al paso de firma, como si se hubiera elegido a mano.
    showView("sign");
    resetSign();
    const dt = new DataTransfer();
    dt.items.add(file);
    $("#sign-file").files = dt.files;
    $("#sign-file").dispatchEvent(new Event("change"));
  });
  $("#tpl-form").replaceChildren(form);
  $("input", form)?.focus();
}

$("#tpl-upload").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  e.target.value = "";
  if (!file) return;
  const { ok, data } = await api("/templates", { file });
  if (!ok) return toast(data.message ?? "No se pudo subir la plantilla");
  toast(`Plantilla «${data.title}» añadida`);
  openTemplate(data.id);
});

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
applyPrefs(loadPrefs());
renderHistory();
setInterval(() => loadStatus().catch(() => {}), 60_000); // contador de notificaciones al día
loadStatus().catch(() => toast("No se puede conectar con el servidor"));
function routeHash() {
  const sign = location.hash.match(/^#firmar=([\w.-]+)$/);
  if (sign) return openSignerLink(sign[1]), true;
  const qr = location.hash.match(/^#verificar=([\w-]+)$/);
  if (qr) return openVerifyFromQr(qr[1]), true;
  return false;
}
window.addEventListener("hashchange", routeHash);
if (!routeHash()) {
  let initial = "sign";
  try { initial = localStorage.getItem("lacre.view") ?? "sign"; } catch {}
  showView(VIEW_NAMES[initial] && initial !== "signer" ? initial : "sign");
}
