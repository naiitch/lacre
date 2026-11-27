# firma-docs (MVP)

Firma y verificación de PDFs con Ed25519, con análisis previo por IA (local y gratis por defecto).

## Arrancar
```powershell
npm install
copy .env.example .env   # y edita la passphrase
npm run dev
```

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

Probar: `npm run sample:pdf` y luego `npm run analyze -- samples/contrato-prueba.pdf`.

## Diseño
- Se firma el **JSON canónico** del recibo (hash SHA-256 de los bytes exactos, tamaño, nombre, fecha, `kid`). Alterar cualquier campo invalida la firma.
- Clave privada cifrada (AES-256-CBC, PKCS#8) en `keys/`. Las públicas se archivan para siempre en `keys/public/`, así los recibos siguen verificándose tras rotar.
- Tipo de archivo validado por bytes (`%PDF-`), no por extensión.

## Pendiente (fase 2)
OCR para PDFs escaneados, varios firmantes, sellado de tiempo RFC 3161, KMS/Vault, log de auditoría encadenado, frontend.
