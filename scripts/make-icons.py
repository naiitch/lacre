"""Genera los iconos propios de Lacre (public/assets/icons/*.svg).

Todos siguen la misma receta, en la línea del estilo Aero: degradado de color,
contorno más oscuro, banda de brillo arriba y sombra suave. Para cambiar un icono,
edita su dibujo aquí y vuelve a ejecutar: python scripts/make-icons.py
"""
from pathlib import Path

OUT = Path(__file__).resolve().parent.parent / "public" / "assets" / "icons"

# Paletas: (claro, medio, oscuro, contorno)
BLUE = ("#bfe6ff", "#3a8fdc", "#145196", "#0b3466")
GREEN = ("#d4ffcc", "#3fbf4c", "#16731f", "#0c4a13")
RED = ("#ffd0c8", "#e0483a", "#9c1a14", "#5e0b08")
AMBER = ("#fff1bf", "#f2b230", "#a8650a", "#6b3e04")
PAPER = ("#ffffff", "#eef3f8", "#c9d6e2", "#7d93a8")
GOLD = ("#fff4c4", "#e9b93b", "#9c6b0c", "#5e3f05")
SLATE = ("#e3edf5", "#8aa3b8", "#4b6478", "#2b3d4c")


def defs(pal, gid="g"):
    light, mid, dark, _ = pal
    return f'''<defs>
<radialGradient id="{gid}" cx="35%" cy="25%" r="85%"><stop offset="0" stop-color="{light}"/><stop offset=".55" stop-color="{mid}"/><stop offset="1" stop-color="{dark}"/></radialGradient>
<linearGradient id="gloss" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#fff" stop-opacity=".85"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>
<filter id="sh" x="-20%" y="-20%" width="140%" height="150%"><feDropShadow dx="0" dy="2" stdDeviation="1.5" flood-color="#001a33" flood-opacity=".35"/></filter>
</defs>'''


def svg(body, pal, extra_defs=""):
    return (f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">{defs(pal)}{extra_defs}'
            f'<g filter="url(#sh)">{body}</g></svg>\n')


def gloss(cx, cy, rx, ry):
    return f'<ellipse cx="{cx}" cy="{cy}" rx="{rx}" ry="{ry}" fill="url(#gloss)" opacity=".7"/>'


def shield(pal, mark):
    stroke = pal[3]
    return svg(f'''<path d="M32 5 54 12v17c0 15-9.5 25-22 30C19.5 54 10 44 10 29V12z" fill="url(#g)" stroke="{stroke}" stroke-width="1.6" stroke-linejoin="round"/>
{gloss(32, 18, 16, 8)}{mark}''', pal)


WHITE_MARK = 'fill="none" stroke="#fff" stroke-width="6" stroke-linecap="round" stroke-linejoin="round"'

ICONS = {
    # Documento con esquina doblada y líneas de texto
    "documento": svg(f'''<path d="M14 5h26l12 12v42H14z" fill="url(#g)" stroke="{PAPER[3]}" stroke-width="1.4" stroke-linejoin="round"/>
<path d="M40 5v12h12" fill="#dde6ef" stroke="{PAPER[3]}" stroke-width="1.4" stroke-linejoin="round"/>
<path d="M21 26h24M21 33h24M21 40h24M21 47h15" stroke="#7aa7d6" stroke-width="2.4" stroke-linecap="round"/>
{gloss(30, 12, 12, 5)}''', PAPER),

    # Recibo: hoja con un pequeño sello rojo
    "recibo": svg(f'''<path d="M14 5h36v54l-6-4-6 4-6-4-6 4-6-4-6 4z" fill="url(#g)" stroke="{PAPER[3]}" stroke-width="1.4" stroke-linejoin="round"/>
<path d="M21 16h22M21 23h22M21 30h14" stroke="#7aa7d6" stroke-width="2.4" stroke-linecap="round"/>
<circle cx="38" cy="43" r="8" fill="#c22a24" stroke="#6d0e11" stroke-width="1.2"/><circle cx="38" cy="43" r="5" fill="none" stroke="#f08a80" stroke-width="1"/>
{gloss(30, 11, 12, 4)}''', PAPER),

    # Sobre de correo
    "correo": svg(f'''<rect x="6" y="14" width="52" height="36" rx="4" fill="url(#g)" stroke="{BLUE[3]}" stroke-width="1.6"/>
<path d="M8 17l24 19 24-19" fill="none" stroke="#fff" stroke-width="3" stroke-linejoin="round" opacity=".9"/>
{gloss(32, 20, 22, 6)}''', BLUE),

    # Sobre con dos personas (varios firmantes)
    "firmantes": svg(f'''<rect x="4" y="24" width="38" height="28" rx="3" fill="url(#g)" stroke="{BLUE[3]}" stroke-width="1.5"/>
<path d="M6 27l17 13 17-13" fill="none" stroke="#fff" stroke-width="2.6" stroke-linejoin="round" opacity=".9"/>
<circle cx="47" cy="17" r="7" fill="url(#p)" stroke="{GREEN[3]}" stroke-width="1.3"/><path d="M35 44c0-9 5-15 12-15s12 6 12 15z" fill="url(#p)" stroke="{GREEN[3]}" stroke-width="1.3"/>
<circle cx="34" cy="10" r="5" fill="url(#p)" stroke="{GREEN[3]}" stroke-width="1.2" opacity=".85"/>
{gloss(23, 29, 15, 4)}''', BLUE,
        '<radialGradient id="p" cx="35%" cy="25%" r="85%"><stop offset="0" stop-color="#d4ffcc"/><stop offset=".6" stop-color="#3fbf4c"/><stop offset="1" stop-color="#16731f"/></radialGradient>'),

    # Escudos: firma, verificado y error
    "escudo": shield(BLUE, f'<path d="M22 31l7 7 13-14" {WHITE_MARK}/>'),
    "escudo-ok": shield(GREEN, f'<path d="M21 31l8 8 14-15" {WHITE_MARK}/>'),
    "escudo-error": shield(RED, f'<path d="M23 22l18 18M41 22 23 40" {WHITE_MARK}/>'),

    # Aviso: triángulo ámbar con exclamación
    "aviso": svg(f'''<path d="M32 6 60 56H4z" fill="url(#g)" stroke="{AMBER[3]}" stroke-width="1.8" stroke-linejoin="round"/>
<path d="M32 24v15" stroke="#4a2a00" stroke-width="5.5" stroke-linecap="round"/><circle cx="32" cy="47" r="3.3" fill="#4a2a00"/>
{gloss(32, 26, 11, 9)}''', AMBER),

    # Información: esfera azul con «i»
    "info": svg(f'''<circle cx="32" cy="32" r="26" fill="url(#g)" stroke="{BLUE[3]}" stroke-width="1.6"/>
<circle cx="32" cy="19" r="3.8" fill="#fff"/><path d="M32 28v18" stroke="#fff" stroke-width="6" stroke-linecap="round"/>
{gloss(32, 17, 17, 9)}''', BLUE),

    # Análisis: lupa sobre un documento
    "analizar": svg(f'''<path d="M10 6h24l10 10v40H10z" fill="#f5f8fb" stroke="{PAPER[3]}" stroke-width="1.3" stroke-linejoin="round"/>
<path d="M16 20h18M16 27h14M16 34h10" stroke="#9fbcd8" stroke-width="2.2" stroke-linecap="round"/>
<circle cx="36" cy="36" r="13" fill="url(#g)" fill-opacity=".55" stroke="{SLATE[3]}" stroke-width="3.2"/>
<path d="M45.5 45.5 57 57" stroke="{SLATE[3]}" stroke-width="6.5" stroke-linecap="round"/>
<ellipse cx="32" cy="31" rx="6" ry="3.5" fill="#fff" opacity=".75"/>''', BLUE),

    # Hora / sello de tiempo: reloj
    "reloj": svg(f'''<circle cx="32" cy="32" r="26" fill="url(#g)" stroke="{SLATE[3]}" stroke-width="1.6"/>
<circle cx="32" cy="32" r="20" fill="#fdfdfd" stroke="{SLATE[2]}" stroke-width="1"/>
<path d="M32 15v3M32 46v3M15 32h3M46 32h3" stroke="{SLATE[3]}" stroke-width="2" stroke-linecap="round"/>
<path d="M32 32V21M32 32l8 5" stroke="#1d2a33" stroke-width="2.8" stroke-linecap="round"/><circle cx="32" cy="32" r="2.4" fill="#c22a24"/>
{gloss(32, 18, 15, 6)}''', SLATE),

    # Claves: llave dorada
    "llave": svg(f'''<circle cx="21" cy="24" r="13" fill="url(#g)" stroke="{GOLD[3]}" stroke-width="1.6"/><circle cx="21" cy="24" r="5" fill="#fff8e0" stroke="{GOLD[3]}" stroke-width="1.3"/>
<path d="M30 33 54 57M44 47l5-5M50 53l5-5" stroke="{GOLD[3]}" stroke-width="8" stroke-linecap="round"/>
<path d="M30 33 54 57M44 47l5-5M50 53l5-5" stroke="url(#g)" stroke-width="5" stroke-linecap="round"/>
{gloss(18, 17, 8, 4)}''', GOLD),

    # Auditoría: libro de registro con línea de pulso
    "registro": svg(f'''<rect x="10" y="6" width="44" height="52" rx="3" fill="url(#g)" stroke="{SLATE[3]}" stroke-width="1.5"/>
<rect x="16" y="12" width="32" height="40" rx="2" fill="#f7fafc" stroke="{SLATE[2]}" stroke-width="1"/>
<path d="M19 34h7l4-10 5 18 4-8h7" fill="none" stroke="#2fa34a" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"/>
{gloss(32, 13, 18, 5)}''', SLATE),

    # Equipo (barra de dirección)
    "equipo": svg(f'''<rect x="6" y="9" width="52" height="34" rx="3" fill="url(#g)" stroke="{SLATE[3]}" stroke-width="1.5"/>
<rect x="11" y="14" width="42" height="24" rx="1.5" fill="#2f7fc9"/><path d="M24 43h16l3 10H21z" fill="url(#g)" stroke="{SLATE[3]}" stroke-width="1.3"/>
<rect x="16" y="52" width="32" height="5" rx="2" fill="url(#g)" stroke="{SLATE[3]}" stroke-width="1.2"/>
{gloss(32, 18, 18, 4)}''', SLATE),

    # Persona (partes del contrato)
    "persona": svg(f'''<circle cx="32" cy="20" r="12" fill="url(#g)" stroke="{GREEN[3]}" stroke-width="1.6"/>
<path d="M10 58c0-14 10-23 22-23s22 9 22 23z" fill="url(#g)" stroke="{GREEN[3]}" stroke-width="1.6"/>
{gloss(32, 14, 8, 4)}{gloss(32, 41, 15, 4)}''', GREEN),

    # Importes: moneda
    "importe": svg(f'''<circle cx="32" cy="32" r="25" fill="url(#g)" stroke="{GOLD[3]}" stroke-width="1.8"/>
<circle cx="32" cy="32" r="19" fill="none" stroke="#fff3c0" stroke-width="1.4" opacity=".8"/>
<path d="M39 22a11 11 0 1 0 0 20M19 29h16M19 35h16" fill="none" stroke="{GOLD[3]}" stroke-width="3.4" stroke-linecap="round"/>
{gloss(32, 18, 16, 7)}''', GOLD),
}

ICONS.update({
    # Plantilla: hoja con huecos punteados para rellenar
    "plantilla": svg(f'''<path d="M14 5h26l12 12v42H14z" fill="url(#g)" stroke="{PAPER[3]}" stroke-width="1.4" stroke-linejoin="round"/>
<path d="M40 5v12h12" fill="#dde6ef" stroke="{PAPER[3]}" stroke-width="1.4" stroke-linejoin="round"/>
<path d="M21 25h10M21 35h6M21 45h12" stroke="#7aa7d6" stroke-width="2.4" stroke-linecap="round"/>
<path d="M34 25h11M30 35h15M36 45h9" stroke="#e0483a" stroke-width="2.4" stroke-linecap="round" stroke-dasharray="2 3"/>
{gloss(30, 12, 12, 5)}''', PAPER),

    # Comparar: dos hojas superpuestas con una flecha de ida y vuelta
    "comparar": svg(f'''<path d="M6 8h22l8 8v34H6z" fill="#f5f8fb" stroke="{PAPER[3]}" stroke-width="1.3" stroke-linejoin="round"/>
<path d="M12 22h16M12 29h12M12 36h16" stroke="#9fbcd8" stroke-width="2.2" stroke-linecap="round"/>
<path d="M28 16h22l8 8v34H28z" fill="url(#g)" stroke="{PAPER[3]}" stroke-width="1.3" stroke-linejoin="round"/>
<path d="M34 30h16M34 37h10M34 44h16" stroke="#7aa7d6" stroke-width="2.2" stroke-linecap="round"/><path d="M44 37h6" stroke="#3fbf4c" stroke-width="2.6" stroke-linecap="round"/>
{gloss(42, 21, 10, 4)}''', PAPER),

    # QR: marco azul con módulos
    "qr": svg(f'''<rect x="6" y="6" width="52" height="52" rx="6" fill="url(#g)" stroke="{BLUE[3]}" stroke-width="1.6"/>
<rect x="12" y="12" width="40" height="40" rx="2" fill="#fff"/>
<path d="M15 15h11v11H15zM38 15h11v11H38zM15 38h11v11H15z" fill="none" stroke="#123" stroke-width="3"/>
<path d="M19 19h3v3h-3zM42 19h3v3h-3zM19 42h3v3h-3zM31 15h3v4h-3zM31 23h4v3h-4zM38 31h4v4h-4zM45 31h4v3h-4zM31 31h4v4h-4zM31 40h3v3h-3zM38 40h4v4h-4zM45 45h4v4h-4zM36 46h4v3h-4z" fill="#123"/>
{gloss(32, 12, 22, 4)}''', BLUE),

    # Notificaciones: campana dorada
    "campana": svg(f'''<path d="M32 8c-9 0-15 7-15 16v11l-5 8v3h40v-3l-5-8V24c0-9-6-16-15-16z" fill="url(#g)" stroke="{GOLD[3]}" stroke-width="1.6" stroke-linejoin="round"/>
<path d="M26 49a6 6 0 0 0 12 0" fill="url(#g)" stroke="{GOLD[3]}" stroke-width="1.6"/>
<circle cx="32" cy="7" r="3" fill="url(#g)" stroke="{GOLD[3]}" stroke-width="1.3"/>
{gloss(28, 18, 8, 6)}''', GOLD),

    # Ajustes: engranaje
    "ajustes": svg(f'''<path d="M28 4h8l1.5 7 5 2.1 6-3.9 5.7 5.7-3.9 6 2.1 5 7 1.5v8l-7 1.5-2.1 5 3.9 6-5.7 5.7-6-3.9-5 2.1L36 60h-8l-1.5-7-5-2.1-6 3.9-5.7-5.7 3.9-6-2.1-5L4 36v-8l7-1.5 2.1-5-3.9-6 5.7-5.7 6 3.9 5-2.1z" fill="url(#g)" stroke="{SLATE[3]}" stroke-width="1.4" stroke-linejoin="round"/>
<circle cx="32" cy="32" r="9" fill="#f3f7fa" stroke="{SLATE[3]}" stroke-width="1.6"/>
{gloss(30, 16, 14, 6)}''', SLATE),
})

if __name__ == "__main__":
    OUT.mkdir(parents=True, exist_ok=True)
    for name, content in ICONS.items():
        (OUT / f"{name}.svg").write_text(content, encoding="utf-8")
    print(f"{len(ICONS)} iconos en {OUT}")
