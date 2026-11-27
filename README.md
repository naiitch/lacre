# firma-docs (MVP)

Firma y verificación de PDFs con Ed25519. Fase 1 de la ficha: subir → firmar → recibo → verificar.

## Arrancar
```powershell
npm install
$env:SIGNING_KEY_PASSPHRASE = "una-frase-larga-y-secreta"
npm run dev
```

## API
| Método | Ruta | Cuerpo (multipart) | Respuesta |
|---|---|---|---|
| POST | `/sign` | `file` (PDF, máx. 10 MB) | Recibo JSON firmado |
| POST | `/verify` | `file` + `receipt` (JSON) | `{ valid: true, ... }` o `{ valid: false, reason }` |
| GET | `/keys` | — | Claves públicas por `kid` |
| POST | `/analyze` | `file` (PDF) | Análisis con IA (200) o `needs_review` (422). 503 sin `ANTHROPIC_API_KEY` |

### Análisis con IA
- Modelo por defecto `claude-opus-5-5` (cambiable con `EXTRACTION_MODEL`), salida validada con Zod.
- Cada dato lleva su **cita literal** para revisarlo; el texto que parezca una instrucción para la IA se devuelve en `suspiciousContent`.
- Fallback del lado del servidor si el modelo rechaza la petición. Si la salida no valida tras un reintento → `needs_review`.
- El análisis **no se firma**: es ayuda para revisar. Lo que se firma son los bytes del documento.

Motivos de fallo: `recibo_mal_formado`, `version_no_soportada`, `clave_desconocida`, `firma_invalida` (recibo alterado), `documento_modificado`.

## Diseño
- Se firma el **JSON canónico** del recibo (hash SHA-256 de los bytes exactos, tamaño, nombre, fecha, `kid`). Alterar cualquier campo invalida la firma.
- Clave privada cifrada (AES-256-CBC, PKCS#8) en `keys/`. Las públicas se archivan para siempre en `keys/public/`, así los recibos siguen verificándose tras rotar.
- Tipo de archivo validado por bytes (`%PDF-`), no por extensión.

## Pendiente (fase 2)
Comprobar las citas contra el texto real del PDF, varios firmantes, sellado de tiempo RFC 3161, KMS/Vault, log de auditoría encadenado, frontend.
