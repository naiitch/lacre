# Sello · firma y verificación de documentos

[![CI](https://github.com/naiitch/firma-docs/actions/workflows/ci.yml/badge.svg)](https://github.com/naiitch/firma-docs/actions/workflows/ci.yml)

Sube un PDF, deja que una IA local te señale los riesgos, fírmalo y obtén un recibo que cualquiera puede verificar. También permite que firmen varias personas.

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

Con 8 GB de RAM, `qwen3.5:4b` funciona (unos 7 minutos por página, sin GPU). Con 32 GB usa un modelo mayor, por ejemplo `gemma3:12b`, y cámbialo en `OLLAMA_MODEL`.

**4. Arranca**

```powershell
npm run dev
```

Abre **http://localhost:3000**.

La primera vez se crea la clave de firma en `keys/`. Haz una copia de seguridad de esa carpeta.

## Cómo se usa

| Sección | Qué haces |
|---|---|
| **Firmar** | Eliges un PDF, opcionalmente lo analizas con IA, confirmas que lo has leído y descargas el **recibo** (`.json`). Guárdalo junto al PDF. |
| **Firmar con varias personas** | Desde *Firmar*, añades el nombre y el email de cada firmante. Cada uno recibe un enlace propio; cuando han firmado todos, se genera un **recibo conjunto**. |
| **Sobres** | Ves quién ha firmado y quién falta, envías recordatorios y descargas el recibo conjunto. |
| **Verificar** | Subes un PDF y su recibo y te dice si el documento está íntegro, quién lo firmó y cuándo. |
| **Auditoría** | Historial de todo lo que ha pasado, con comprobación de que nadie lo ha alterado. |
| **Claves** | Claves públicas para que otros verifiquen tus firmas. |

## Configuración opcional

Todo se configura en `.env`. En `.env.example` están todas las opciones comentadas.

### IA de pago (Claude) en lugar de Ollama

```
EXTRACTOR=claude
ANTHROPIC_API_KEY=sk-ant-...
```

### Enviar las invitaciones por correo

Sin configurar nada, los correos **no se envían**: se guardan como `.eml` en `outbox/` para que puedas revisarlos. Para enviarlos de verdad (ejemplo con Gmail y una [contraseña de aplicación](https://myaccount.google.com/apppasswords)):

```
SMTP_HOST=smtp.gmail.com
SMTP_PORT=587
SMTP_USER=tu-cuenta@gmail.com
SMTP_PASS=<contraseña de aplicación>
MAIL_FROM=Sello <tu-cuenta@gmail.com>
APP_URL=https://la-direccion-publica-de-sello
```

`APP_URL` es la dirección que aparecerá en los enlaces de los correos.

### Guardar las pruebas de auditoría fuera del equipo

Sello sella periódicamente su historial con una autoridad externa. Para que esas pruebas sirvan si alguien borra el historial, guárdalas en otro sitio (otro disco, una carpeta sincronizada en la nube…):

```
AUDIT_ANCHOR_DIR=D:/copias/sello-anclajes
```

### Clave de firma en HashiCorp Vault (producción)

En lugar de guardar la clave cifrada en disco, puede vivir en Vault sin salir nunca de él:

```
VAULT_ADDR=http://127.0.0.1:8200
VAULT_TOKEN=<token>
```

Los pasos están en [docs/vault.md](docs/vault.md).

### Documentos escaneados (OCR)

No hay que configurar nada: si un PDF no tiene texto, Sello lo lee con OCR en tu equipo. La primera vez descarga el modelo de español (unos 20 MB).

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
| `npm run dev` | Arranca Sello y lo reinicia al cambiar el código |
| `npm start` | Arranca Sello |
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
| Error al usar Vault | Vault tiene que estar arrancado y desprecintado antes de arrancar Sello. |

## Qué validez tiene

Es **firma electrónica simple**: demuestra qué documento se firmó, cuándo (con sello de tiempo de una autoridad externa) y que no ha cambiado. No es una firma cualificada según eIDAS. El análisis de la IA es una ayuda y no sustituye leer el documento.
