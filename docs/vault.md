# Claves en HashiCorp Vault

Con `VAULT_ADDR` configurado, Sello no guarda ninguna clave privada: la clave Ed25519
se genera **dentro de Vault** (motor Transit, no exportable) y Sello solo le pide firmas.

## Probar en local (modo desarrollo)

El modo `-dev` guarda todo **en memoria**: al cerrar Vault la clave desaparece. Solo para pruebas.

```powershell
vault server -dev -dev-listen-address=127.0.0.1:8200 -dev-root-token-id=<token-largo-aleatorio>
```

```powershell
$env:VAULT_ADDR = "http://127.0.0.1:8200"; $env:VAULT_TOKEN = "<token>"; vault secrets enable transit
```

En `.env`:

```
VAULT_ADDR=http://127.0.0.1:8200
VAULT_TOKEN=<token>
```

Al arrancar, Sello crea la clave `transit/keys/sello` si no existe.

## Producción

1. Vault con almacenamiento persistente (Raft), TLS y *auto-unseal* o un procedimiento de desprecintado documentado.
2. Crear la clave a mano, sin posibilidad de exportarla ni borrarla:
   ```
   vault write transit/keys/sello type=ed25519 exportable=false allow_plaintext_backup=false
   vault write transit/keys/sello/config deletion_allowed=false
   ```
3. Dar a Sello un token con **solo** esta política (no el token raíz):
   ```hcl
   # sello.hcl
   path "transit/sign/sello"  { capabilities = ["update"] }
   path "transit/keys/sello"  { capabilities = ["read"] }
   ```
   ```
   vault policy write sello sello.hcl
   vault token create -policy=sello -period=24h
   ```
   Con esta política Sello no puede crear ni rotar la clave: hazlo tú con un token de administración.
4. Rotar cuando toque: `vault write -f transit/keys/sello/rotate` y reiniciar Sello. Las versiones
   antiguas siguen en Vault y sus públicas en `keys/public/`, así que los recibos viejos se siguen verificando.

## Qué cambia respecto a la clave local

| | Local (`SIGNING_KEY_PASSPHRASE`) | Vault |
|---|---|---|
| Dónde está la privada | En disco, cifrada | Dentro de Vault, no exportable |
| Si roban el servidor | Con la passphrase, pueden firmar | No pueden firmar sin un token válido |
| Revocar el acceso | Cambiar la clave | Revocar el token |
| Quién firmó qué | Solo el registro de Sello | También el registro de auditoría de Vault |

Las claves públicas de ambos modos conviven en `keys/public/`: pasar de local a Vault no invalida nada.
