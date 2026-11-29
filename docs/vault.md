# Claves en HashiCorp Vault

Con `VAULT_ADDR` configurado, Lacre no guarda ninguna clave privada: la clave Ed25519
se genera **dentro de Vault** (motor Transit, no exportable) y Lacre solo le pide firmas.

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

Al arrancar, Lacre crea la clave `transit/keys/lacre` si no existe.

## Producción

1. Vault con almacenamiento persistente (Raft), TLS y *auto-unseal* o un procedimiento de desprecintado documentado.
2. Crear la clave a mano, sin posibilidad de exportarla ni borrarla:
   ```
   vault write transit/keys/lacre type=ed25519 exportable=false allow_plaintext_backup=false
   vault write transit/keys/lacre/config deletion_allowed=false
   ```
3. Dar a Lacre un token con **solo** esta política (no el token raíz):
   ```hcl
   # lacre.hcl
   path "transit/sign/lacre"  { capabilities = ["update"] }
   path "transit/keys/lacre"  { capabilities = ["read"] }
   ```
   ```
   vault policy write lacre lacre.hcl
   vault token create -policy=lacre -period=24h
   ```
   Con esta política Lacre no puede crear ni rotar la clave: hazlo tú con un token de administración.
4. Rotar cuando toque: `vault write -f transit/keys/lacre/rotate` y reiniciar Lacre. Las versiones
   antiguas siguen en Vault y sus públicas en `keys/public/`, así que los recibos viejos se siguen verificando.

## Qué cambia respecto a la clave local

| | Local (`SIGNING_KEY_PASSPHRASE`) | Vault |
|---|---|---|
| Dónde está la privada | En disco, cifrada | Dentro de Vault, no exportable |
| Si roban el servidor | Con la passphrase, pueden firmar | No pueden firmar sin un token válido |
| Revocar el acceso | Cambiar la clave | Revocar el token |
| Quién firmó qué | Solo el registro de Lacre | También el registro de auditoría de Vault |

Las claves públicas de ambos modos conviven en `keys/public/`: pasar de local a Vault no invalida nada.
