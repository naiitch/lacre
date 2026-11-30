# Lacre

[![CI](https://github.com/naiitch/lacre/actions/workflows/ci.yml/badge.svg)](https://github.com/naiitch/lacre/actions/workflows/ci.yml)

Firma y verificación de documentos PDF, con sello de tiempo, firma por varias personas, análisis previo con IA local y registro de auditoría.

## El proyecto

### Problema y objetivo

Los contratos y presupuestos se intercambian por correo o mensajería sin forma de demostrar después qué versión se firmó, cuándo y si se ha modificado. Además, rara vez se leen enteros antes de firmar, y las plataformas de firma comerciales cobran por documento y custodian las claves y los datos.

Lacre permite **revisar un documento con ayuda de una IA, firmarlo y demostrar más tarde que no ha cambiado**, sin depender de un tercero para verificarlo.

### Tipo de producto

Aplicación web con API, pensada para autónomos, pymes, gestorías y equipos que necesitan firmar o hacer firmar documentos y conservar una prueba verificable. Funciona en local o en un servidor propio.

### Flujos

**Uso**
1. Se sube un PDF. Si es un escaneado, se reconoce el texto con OCR.
2. La IA extrae partes, importes, fechas y cláusulas de riesgo, cada dato con su cita literal comprobada contra el documento, y avisa de instrucciones ocultas dirigidas a la IA.
3. Se firma (una persona) o se crea un sobre con varios firmantes, que reciben un enlace propio por correo.
4. Se obtiene un recibo firmado y sellado en el tiempo por una autoridad externa.
5. Cualquiera puede verificar el PDF con su recibo.

**Gestión**
- Seguimiento de sobres: quién ha firmado, recordatorios y recibo conjunto.
- Registro de auditoría encadenado, con anclajes periódicos guardados fuera del servidor.
- Claves de firma con rotación, en disco cifradas o en HashiCorp Vault.

### IA: local hoy, escalable a la nube

Actualmente el análisis se hace con **IA local** (Ollama), gratis y sin que los documentos salgan del equipo. El diseño separa el análisis del resto del sistema, así que **pasar a la nube es un cambio de configuración**, no de código:

| | Local (actual) | Nube |
|---|---|---|
| Motor | Ollama (`qwen3.5:4b` en 8 GB; 8–14B con 32 GB) | Claude por API (`EXTRACTOR=claude`) |
| Coste | Gratis | Por documento analizado |
| Privacidad | El documento no sale del equipo | El documento se envía al proveedor |
| Velocidad | Minutos por página sin GPU | Segundos |
| PDF escaneados | OCR local con Tesseract | El modelo lee el PDF directamente |

Para escalar el resto del sistema a la nube, cada pieza tiene su equivalente gestionado:

| Pieza | Local / autoalojado | Nube |
|---|---|---|
| Servidor | Node.js en el propio equipo | Cualquier PaaS con Node (contenedor) |
| Claves de firma | Disco cifrado o Vault | Vault gestionado o un KMS |
| Documentos y sobres | Carpetas locales | Almacenamiento de objetos (S3 o similar) |
| Correo | Bandeja local o SMTP | Servicio de correo transaccional |
| Pruebas de auditoría | Carpeta en otro disco | Almacenamiento externo con retención |

### Riesgos previstos y cómo se resuelven

| Riesgo | Solución |
|---|---|
| Robo de la clave de firma | Clave cifrada; en producción, dentro de Vault sin posibilidad de exportarla |
| Recibos antiguos que dejan de verificarse al cambiar de clave | Las claves públicas se conservan para siempre, identificadas en cada recibo |
| Discusión sobre la fecha de la firma | Sello de tiempo RFC 3161 de una autoridad externa (DigiCert) |
| Documento o recibo alterados | La verificación compara la huella exacta del PDF y la firma de todos los datos del recibo |
| La IA inventa datos | Cada dato lleva una cita que se comprueba contra el texto real; las que no aparecen se marcan |
| Instrucciones ocultas en el PDF para manipular a la IA | El contenido se trata como datos y las instrucciones se muestran como aviso |
| Manipulación del historial | Registro encadenado y firmado, con anclajes externos que delatan incluso que se borre el final |
| Enlaces de firma filtrados | Secretos guardados solo como hash, fuera de los logs, y renovables con cada recordatorio |
| Firmas simultáneas en un mismo sobre | Las firmas de un sobre se procesan de una en una |

### Limitaciones

- Es **firma electrónica simple**: demuestra qué documento se firmó, cuándo y que no ha cambiado, pero no es una firma cualificada según eIDAS. El firmante se identifica por tener su enlace; para firma avanzada haría falta verificar su identidad (por ejemplo, con un código por correo o SMS).
- El análisis de la IA es una ayuda y no sustituye leer el documento.

## Arquitectura

```mermaid
flowchart LR
  UI["Interfaz web"] -->|HTTP| API["Servidor Node.js"]
  API --> AN["Análisis: texto, OCR e IA"]
  API --> SG["Firma y verificación"]
  API --> EN["Sobres"]
  API --> AU["Registro de auditoría"]
  AN --> AI["Ollama local o Claude"]
  SG --> KP["Claves: disco o Vault"]
  SG --> TSA["Sellado de tiempo RFC 3161"]
  EN --> SG
  EN --> MAIL["Correo"]
  AU --> KP
  AU --> TSA
  AU --> EXT["Pruebas fuera del servidor"]
```

Un solo servicio Node.js con módulos separados por responsabilidad. Cada dependencia externa (IA, claves, sellado, correo) se usa a través de una interfaz propia, de modo que se puede sustituir sin tocar el resto.

| Módulo | Archivos | Responsabilidad |
|---|---|---|
| Servidor | `server.ts`, `index.ts` | API HTTP, validación de entradas y composición de los módulos según la configuración |
| Firma | `signing.ts`, `canonical.ts` | Recibos firmados y su verificación |
| Claves | `keystore.ts`, `vault-keystore.ts` | Firmar sin exponer la clave privada (disco o Vault) |
| Sellado de tiempo | `timestamp.ts` | Pedir y verificar sellos RFC 3161 |
| Sobres | `envelopes.ts`, `mail.ts` | Varios firmantes, enlaces, atestaciones e invitaciones |
| Análisis | `analysis.ts`, `extraction.ts`, `ollama.ts`, `openai-compat.ts`, `ocr.ts`, `quotes.ts` | Texto, OCR, extracción con IA (local, Claude o compatible con OpenAI) y comprobación de citas |
| Auditoría | `audit.ts`, `auto-anchor.ts` | Registro encadenado y anclajes externos |
| Recibos y QR | `receipts.ts` | Copia de cada recibo para volver a descargarlo y verificarlo con un QR |
| Notificaciones | `notifications.ts` | Avisos de sobres y recordatorios de vencimiento |
| Comparar | `compare.ts` | Diferencias palabra a palabra entre dos versiones |
| Plantillas | `templates.ts`, `templates/` | Modelos con huecos que se convierten en PDF |
| Ajustes | `settings.ts` | Motor de IA y datos del usuario, cambiables sin reiniciar |
| Interfaz | `public/` | Aplicación web servida por el propio servidor |

### Decisiones y por qué

| Decisión | Motivo |
|---|---|
| **Node.js + TypeScript + Fastify** | Un solo lenguaje en servidor e interfaz, tipado estricto para código criptográfico, y Fastify por su validación de entradas y su rendimiento con subidas de archivos. |
| **Interfaz sin framework** | Es una aplicación pequeña: sin paso de compilación ni dependencias de frontend que mantener. Todo el contenido externo se pinta como texto, nunca como HTML, para que un PDF no pueda inyectar código. |
| **Ed25519** | Firmas cortas y rápidas, sin parámetros que configurar mal, y soportado de forma nativa por Node y por Vault. |
| **JSON canónico** | El recibo se firma tras ordenar sus claves, así el mismo contenido produce siempre los mismos bytes y la verificación no depende de cómo se formateó el archivo. |
| **Se firma la huella exacta del PDF, no el análisis** | La prueba no depende de la IA: el análisis puede equivocarse, la huella no. |
| **Sello de tiempo sobre la firma (RFC 3161)** | La fecha la certifica un tercero de confianza en lugar del reloj del servidor. Solo se envía un hash: el documento no sale del equipo. |
| **Claves detrás de una interfaz (`KeyProvider`)** | El resto del sistema pide "firma esto" y nunca ve la clave privada. Por eso pasar de clave en disco a Vault no cambió la lógica de firma. Las claves públicas se archivan para siempre, así ningún recibo antiguo deja de verificarse. |
| **IA detrás de una interfaz (`Extractor`)** | Ollama, Claude o cualquier API compatible con OpenAI son intercambiables desde Ajustes, sin reiniciar. Las citas se comprueban fuera del modelo, contra el texto real, porque no se debe confiar en lo que devuelve la IA. |
| **OCR solo si el PDF no tiene texto** | Si existe capa de texto se usa tal cual, para seguir detectando texto oculto, que el OCR no vería. |
| **Registro de auditoría en archivo, encadenado y firmado** | Cualquier cambio en una entrada rompe la cadena. Una cola garantiza el orden aunque lleguen eventos a la vez. Los anclajes con sello de tiempo, copiados fuera del servidor, cubren el único caso que la cadena no detecta: que se borre el final. |
| **Almacenamiento en archivos, sin base de datos** | Para el volumen de un despacho o una pyme basta, y simplifica la instalación y las copias de seguridad. Cada almacén está aislado en su módulo, así que pasar a una base de datos o a almacenamiento de objetos no afecta al resto. |
| **Secretos de los enlaces solo como hash** | Si alguien obtiene los archivos del servidor, no puede firmar en nombre de nadie. Los enlaces tampoco aparecen en los logs. |
| **Tests sin red y CI en cada cambio** | Los servicios externos (IA, autoridad de sellado, correo, Vault) se simulan o se usan con respuestas reales guardadas, así los tests son rápidos y deterministas. |

## Requisitos

- **Node.js 24** o superior: `node -v`
- **Ollama** (opcional, para el análisis con IA): https://ollama.com

## Puesta en marcha

**1. Instala las dependencias**

```powershell
npm install
```

**2. Crea tu configuración**

```powershell
copy .env.example .env
```

Abre `.env` y cambia `SIGNING_KEY_PASSPHRASE` por una frase larga (16 caracteres como mínimo). Protege la clave de firma: **si la pierdes, no podrás seguir firmando con la misma clave**.

**3. (Opcional) Prepara la IA local**

```powershell
ollama pull qwen3.5:4b
```

Con 8 GB de RAM, `qwen3.5:4b` funciona (unos 7 minutos por página, sin GPU). Con 32 GB descarga un modelo mayor, por ejemplo `gemma3:12b`, y elígelo en **Ajustes**.

**4. Arranca**

```powershell
npm run dev
```

Abre **http://localhost:3000**.

La primera vez se crea la clave de firma en `keys/`. Haz una copia de seguridad de esa carpeta.

## Cómo se usa

| Sección | Qué haces |
|---|---|
| **Firmar** | Eliges un PDF, opcionalmente lo revisas con IA, confirmas que lo has leído y descargas el **recibo** (`.json`). Guárdalo junto al PDF. |
| **Firmar con varias personas** | Desde *Firmar*, añades el nombre y el email de cada firmante. Cada uno recibe un enlace propio; cuando han firmado todos, se genera un **recibo conjunto**. |
| **Plantillas** | Rellenas un modelo (alquiler, préstamo, compraventa, confidencialidad o uno tuyo) y obtienes el PDF, listo para descargar o firmar. |
| **Sobres** | Ves quién ha firmado y quién falta, envías recordatorios y descargas el recibo conjunto. |
| **Verificar** | Subes un PDF y su recibo y te dice si el documento está íntegro, quién lo firmó y cuándo. |
| **Comparar** | Subes dos versiones de un documento y ves qué texto se ha añadido y qué se ha quitado. |
| **QR** | Código QR de cada documento firmado: al escanearlo se abre la verificación con el recibo ya cargado. |
| **Notificaciones** | Documentos que te piden firmar, firmas de otras personas y fechas próximas de tus documentos. |
| **Auditoría** | Registro de todo lo que ha pasado, con buscador, filtros por día, mes y año, y descarga de recibos. |
| **Claves** | Claves públicas para que otros verifiquen tus firmas. |
| **Ajustes** | Tamaño de letra, contraste, modo oscuro, motor de IA y tu email. |

**Accesibilidad:** tres tamaños de letra, alto contraste, modo oscuro que sigue al sistema, menú recorrible con las flechas ↑ ↓, Alt + ← / → para volver o avanzar y Ctrl + O para abrir un PDF.

Las **plantillas propias** son archivos `.txt` o `.md`: la primera línea `# Título` y cada hueco escrito así: `{{Nombre del campo}}`. Las incluidas están en `templates/base/` y son modelos orientativos que conviene revisar para cada caso.

## Configuración opcional

Todo se configura en `.env`. En `.env.example` están todas las opciones comentadas.

### Revisión con IA en la nube

Se elige en **Ajustes → Revisión con inteligencia artificial**, sin reiniciar:

- **En este equipo** (por defecto): Ollama, gratis y privado.
- **Claude (Anthropic)**: modelo y clave de API.
- **ChatGPT u otro servicio compatible con OpenAI** (Mistral, Groq, OpenRouter…): dirección de la API, modelo y clave.

Con un servicio externo, el contenido del documento se envía a ese proveedor y el coste de cada análisis lo paga quien aporta la clave. Las claves se guardan en `settings.json` (fuera de git) y nunca se muestran enteras en la interfaz.

### Enviar las invitaciones por correo

Sin configurar nada, los correos **no se envían**: se guardan como `.eml` en `outbox/` para que puedas revisarlos. Para enviarlos de verdad (ejemplo con Gmail y una [contraseña de aplicación](https://myaccount.google.com/apppasswords)):

```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=tu-cuenta@gmail.com
SMTP_PASS=<contraseña de aplicación>
MAIL_FROM=Lacre <tu-cuenta@gmail.com>
APP_URL=https://la-direccion-publica-de-lacre
```

`APP_URL` es la dirección que aparecerá en los enlaces de los correos.

### Guardar las pruebas de auditoría fuera del equipo

Lacre sella periódicamente su historial con una autoridad externa. Para que esas pruebas sirvan si alguien borra el historial, guárdalas en otro sitio (otro disco, una carpeta sincronizada en la nube…):

```
AUDIT_ANCHOR_DIR=D:/copias/lacre-anclajes
```

### Clave de firma en HashiCorp Vault (producción)

En lugar de guardar la clave cifrada en disco, puede vivir en Vault sin salir nunca de él:

```
VAULT_ADDR=http://127.0.0.1:8200
VAULT_TOKEN=<token>
```

Los pasos están en [docs/vault.md](docs/vault.md).

### Documentos escaneados (OCR)

No hay que configurar nada: si un PDF no tiene texto, Lacre lo lee con OCR en tu equipo. La primera vez descarga el modelo de español (unos 20 MB).

## Probar con documentos de ejemplo

```powershell
npm run sample:pdf
```

```powershell
npm run sample:scanned
```

Crean `samples/contrato-prueba.pdf` (con una instrucción oculta para la IA, que debería detectarse) y `samples/contrato-escaneado.pdf` (solo imagen, para el OCR). Puedes subirlos en la interfaz o analizarlos desde la terminal:

```powershell
npm run analyze -- samples/contrato-prueba.pdf
```

## Comandos

| Comando | Qué hace |
|---|---|
| `npm run dev` | Arranca Lacre y lo reinicia al cambiar el código |
| `npm start` | Arranca Lacre |
| `npm test` | Pasa los tests |
| `npm run typecheck` | Comprueba los tipos |
| `npm run analyze -- <pdf>` | Analiza un PDF con la IA desde la terminal |

## Problemas frecuentes

| Síntoma | Solución |
|---|---|
| `Falta SIGNING_KEY_PASSPHRASE` | No existe `.env` o no tiene la frase. Repite el paso 2. |
| No arranca tras cambiar la frase | La clave de `keys/` se cifró con la frase anterior. Vuelve a ponerla. |
| «IA no configurada» o el análisis falla | Comprueba que Ollama está abierto y que descargaste el modelo de `OLLAMA_MODEL`. |
| El análisis tarda mucho | Es normal sin GPU. Puedes firmar sin analizar o usar un modelo más pequeño. |
| El recibo sale «sin sello» | No hubo conexión con la autoridad de sellado. La firma es válida igualmente. |
| Los correos no llegan | Sin `SMTP_HOST` se guardan en `outbox/`. Si usas Gmail, necesitas una contraseña de aplicación. |
| Error al usar Vault | Vault tiene que estar arrancado y desprecintado antes de arrancar Lacre. |
