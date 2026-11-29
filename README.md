# firma-docs (MVP)

Firma y verificación de PDFs con Ed25519, con análisis previo por IA (local y gratis por defecto).

## Arrancar
```powershell
npm install
copy .env.example .env   # y edita la passphrase
npm run dev
```

Abre http://localhost:3000 para usar la interfaz.

[![CI](https://github.com/naiitch/firma-docs/actions/workflows/ci.yml/badge.svg)](https://github.com/naiitch/firma-docs/actions/workflows/ci.yml) En cada push, GitHub Actions comprueba los tipos, pasa los tests (sin red) y busca secretos con gitleaks.

## Interfaz
Estilo Aero (Vista / Frutiger Aero), heredado de archivo-aero: ventana de cristal, navegación lateral, gadgets de reloj, IA activa e historial.
- **Firmar:** elegir PDF (la huella SHA-256 se calcula en el navegador) → análisis con IA → confirmar lectura → recibo descargable.
- **Verificar:** PDF + recibo → íntegro / modificado / recibo alterado.
- **Claves:** claves públicas con la activa marcada.
- Todo lo que viene de la IA se pinta con `textContent`: un PDF no puede inyectar HTML.
- Accesible: enlace para saltar al contenido, foco visible, modo opaco, `prefers-reduced-motion` y `prefers-reduced-transparency`.
- Los iconos y el fondo de `public/assets/` vienen de archivo-aero y son de terceros: no uses el repositorio en público sin sustituirlos.

## API
| Método | Ruta | Cuerpo (multipart) | Respuesta |
|---|---|---|---|
| POST | `/sign` | `file` (PDF, máx. 10 MB) | Recibo JSON firmado |
| POST | `/verify` | `file` + `receipt` (JSON) | `{ valid: true, ... }` o `{ valid: false, reason }` |
| GET | `/keys` | — | Claves públicas por `kid` |
| POST | `/analyze` | `file` (PDF) | Análisis (200) o `needs_review` (422) |

Motivos de fallo al verificar: `recibo_mal_formado`, `version_no_soportada`, `clave_desconocida`, `firma_invalida` (recibo alterado), `documento_modificado`.

## Análisis con IA
| `EXTRACTOR` | Coste | Dónde corre | Lee |
|---|---|---|---|
| `ollama` (por defecto) | Gratis | Tu equipo, los datos no salen | Texto extraído del PDF |
| `claude` | De pago | API de Anthropic (`claude-opus-5-5`, `EXTRACTION_MODEL`) | El PDF directamente |

- **Cambiar de ordenador:** solo cambia `OLLAMA_MODEL` en `.env` (y haz `ollama pull <modelo>`). El contexto se calcula según el tamaño del documento y la salida está acotada, así que no hay más que ajustar.
- Cada dato lleva una **cita literal**; se comprueba contra el texto real del PDF y las que no aparecen salen en `unverifiedQuotes` (señal de alucinación).
- El texto que parezca una instrucción para la IA (incluido texto oculto) se devuelve en `suspiciousContent`.
- Si la salida no valida tras un reintento, o el documento es demasiado largo para el modelo local → `needs_review`. Nunca se trunca en silencio.
- El análisis **no se firma**: es ayuda para revisar. Lo que se firma son los bytes del documento.
- **PDF escaneados (OCR):** si el PDF apenas tiene texto, cada página se renderiza y se reconoce con **Tesseract** (tesseract.js, local: el documento no sale del equipo). La primera vez se descarga el modelo de español (~20 MB) a `.cache/tesseract`. Si el PDF tiene texto, no se hace OCR, para seguir detectando texto oculto. La interfaz marca los escaneados con su confianza, y la comprobación de citas tolera errores sueltos de reconocimiento (una letra por cada 5, el 85 % de las palabras en orden) sin aceptar citas inventadas. Configuración: `OCR_*` en `.env.example`. Probar: `npm run sample:scanned` y `npm run analyze -- samples/contrato-escaneado.pdf`.

Probar: `npm run sample:pdf` y luego `npm run analyze -- samples/contrato-prueba.pdf`.

## Diseño
- Se firma el **JSON canónico** del recibo (hash SHA-256 de los bytes exactos, tamaño, nombre, fecha, `kid`). Alterar cualquier campo invalida la firma.
- **Claves:** con `VAULT_ADDR`, la privada Ed25519 vive en **HashiCorp Vault** (Transit, no exportable) y Sello solo pide firmas; sin él, va cifrada (AES-256-CBC, PKCS#8) en `keys/`. Las públicas de ambos modos se archivan para siempre en `keys/public/`, así los recibos siguen verificándose tras rotar o cambiar de modo. Guía en [docs/vault.md](docs/vault.md).
- Tipo de archivo validado por bytes (`%PDF-`), no por extensión.

## Sello de tiempo (RFC 3161)
- Al firmar, se pide a una autoridad de sellado (TSA) un sello sobre el **SHA-256 de la firma Ed25519** (como CAdES-T). A la TSA solo le llega ese hash.
- Por defecto DigiCert y, si falla, FreeTSA (`TSA_URLS`, separadas por comas; `off` para desactivar). Si ninguna responde, se firma igualmente y el recibo sale sin sello.
- El sello va en `receipt.timestamp` (`tsa`, `genTime`, `token` en DER base64), fuera de lo firmado: no se puede falsificar (debe cuadrar con la firma y estar firmado por la TSA); como mucho se puede quitar.
- `/verify` devuelve `timestamp`: `null` (sin sello), `{ valid: false, reason }` o `{ valid: true, genTime, trusted, tsaName, clockSkew }`.
  - `trusted`: la cadena del certificado de la TSA llega a una raíz de `tsa-roots/` (incluida: DigiCert Trusted Root G4, exportada del almacén de Windows).
  - `clockSkew`: la hora del servidor y la de la TSA difieren más de 10 minutos.
- La verificación de sellos no necesita conexión.

## Varios firmantes (sobres)
- **Crear:** en *Firmar*, elige un PDF → «Firmar con varias personas» → nombre y email de cada firmante (1–10). Cada uno recibe un enlace propio `/#firmar=<token>`; el secreto va tras `#`, así que no llega a los logs del servidor ni en el Referer.
- **Firmar:** la persona abre su enlace, ve el PDF y su huella, escribe su nombre (debe coincidir con el de la invitación) y acepta el consentimiento. El servidor emite una **atestación** Ed25519 con su nombre, email, la huella del PDF y la hora, sellada con RFC 3161.
- **Cerrar:** al firmar la última persona, el sobre se cierra con un **recibo conjunto** firmado que fija todas las atestaciones. Se verifica en *Verificar* como cualquier otro recibo.
- **Seguimiento:** sección *Sobres* (lista guardada en el navegador de quien los crea): progreso, quién falta, copiar enlaces y descargar el recibo conjunto.
- **Seguridad:** tokens guardados solo como hash y comparados en tiempo constante; errores iguales para enlaces inexistentes o falsos; cerrojo por sobre para que dos firmas simultáneas no se pisen; antes de cada firma se comprueba que el PDF guardado no ha cambiado.
- **Correo:** al crear el sobre se puede enviar a cada persona su enlace (con un mensaje opcional) y dar un email propio para recibir el resultado. Al completarse, todos reciben el **recibo conjunto adjunto**.
  - **Recordatorios:** «Recordar a quien falta» genera enlaces **nuevos** para los pendientes (los anteriores dejan de funcionar: solo se guarda su hash) y los envía.
  - **Modos:** con `SMTP_HOST` se envía de verdad (Gmail: `smtp.gmail.com`, 587 y una contraseña de aplicación); sin él, cada correo se guarda como `.eml` en `outbox/` (modo de prueba).
  - Los enlaces se construyen con `APP_URL`, nunca con la cabecera `Host`, para que nadie pueda hacer que los correos apunten a otro dominio. Nombres y mensajes se escapan en el HTML y el asunto no admite saltos de línea.
  - Si un envío falla, el sobre se crea igual y la interfaz indica a quién no llegó para copiar su enlace.
- **Límite:** el firmante se identifica por poseer su enlace o su buzón (firma electrónica simple).
- API: `POST /envelopes` (campos `signers`, `sendInvites`, `message`, `notifyEmail`), `GET /envelopes/sign/:token[/pdf]`, `POST /envelopes/sign/:token`, `GET /envelopes/admin/:token[/pdf]`, `POST /envelopes/admin/:token/remind`.

## Registro de auditoría
- `audit/audit.log` (`AUDIT_LOG`): una entrada JSON por línea para cada inicio, análisis, firma, verificación y anclaje.
- Cada entrada lleva el hash de la anterior y se firma con la clave Ed25519 activa (con su `kid`, así sobrevive a rotaciones). Modificar, borrar, insertar o reordenar entradas rompe la cadena; reescribirla entera exige la clave privada.
- **Anclajes:** `POST /audit/anchor` sella la cabeza con la TSA y devuelve una prueba. Guárdala fuera del servidor: es lo único que delata que alguien borró el final del registro (`POST /audit/check-proof`).
- **Anclaje automático:** el servidor ancla solo cada `AUDIT_ANCHOR_EVERY_MIN` minutos (60) si hubo actividad, cada `AUDIT_ANCHOR_EVERY_EVENTS` eventos (20) y al cerrarse cada sobre. Si la TSA no responde, la actividad queda pendiente y se reintenta en el siguiente disparo. El botón manual pasa por el mismo mecanismo (sin solaparse).
- **Pruebas fuera del servidor:** cada anclaje se copia a `AUDIT_ANCHOR_DIR` (p. ej. una carpeta sincronizada u otro disco) como `anclaje-<seq>-<fecha>.json` y `ultimo-anclaje.json`. Al arrancar y en la sección *Auditoría* se contrastan todas con el registro: si alguien borra o reescribe el final, la interfaz muestra «Falta el final del registro» aunque la cadena restante sea coherente. `GET /audit/auto` devuelve el estado.
- Privacidad: solo hashes, nombres de archivo, `kid`s y resultados. Nunca contenido del documento ni datos de quien usa la web.
- API: `GET /audit?limit=50`, `GET /audit/verify`, `POST /audit/anchor`, `POST /audit/check-proof`. En la interfaz, sección **Auditoría**.

## Pendiente
Verificación de identidad del firmante (código por email/SMS).
