/**
 * Genera samples/contrato-escaneado.pdf: el mismo contrato de prueba, pero como
 * IMAGEN (sin capa de texto), con fondo grisáceo, ligera inclinación y ruido,
 * como saldría de un escáner. Sirve para probar el OCR.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { createCanvas } from "@napi-rs/canvas";
import { PDFDocument } from "pdf-lib";

const lines = [
  "CONTRATO DE PRESTACION DE SERVICIOS DE DESARROLLO WEB",
  "",
  "En Madrid, a 3 de noviembre de 2026.",
  "",
  "De una parte, Estudio Pixel S.L. (el PROVEEDOR), con CIF B-00000000.",
  "De otra parte, Panadería Ejemplo S.L. (el CLIENTE), con CIF B-11111111.",
  "",
  "1. Objeto. El PROVEEDOR desarrollará una tienda online para el CLIENTE.",
  "2. Precio. El precio total es de 4.800,00 EUR más IVA.",
  "3. Plazo. La entrega se realizará antes del 15 de enero de 2027.",
  "4. Mantenimiento. 90,00 EUR al mes durante 12 meses. Se renovará",
  "   automáticamente por periodos anuales salvo preaviso de 90 días.",
  "5. Penalización. Si el CLIENTE resuelve antes de la entrega,",
  "   abonará el 100% del precio.",
  "6. El código fuente seguirá siendo propiedad del PROVEEDOR.",
  "7. Las partes se someten a los juzgados de Bilbao.",
];

// A4 a 150 ppp
const W = 1240;
const H = 1754;
const canvas = createCanvas(W, H);
const ctx = canvas.getContext("2d");
ctx.fillStyle = "#f1efe8"; // papel
ctx.fillRect(0, 0, W, H);

// Ruido de escáner (determinista para que el archivo sea reproducible)
let seed = 42;
const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);
for (let i = 0; i < 9000; i++) {
  ctx.fillStyle = `rgba(80,80,80,${rnd() * 0.25})`;
  ctx.fillRect(rnd() * W, rnd() * H, 1.5, 1.5);
}

ctx.save();
ctx.translate(W / 2, H / 2);
ctx.rotate((0.6 * Math.PI) / 180); // ligera inclinación
ctx.translate(-W / 2, -H / 2);
ctx.fillStyle = "#1d1d1d";
let y = 140;
for (const [i, l] of lines.entries()) {
  ctx.font = i === 0 ? "bold 30px Arial" : "26px Arial";
  ctx.fillText(l, 110, y);
  y += l ? 52 : 30;
}
ctx.font = "italic 26px Arial";
ctx.fillText("Firmado: el PROVEEDOR                 Firmado: el CLIENTE", 110, y + 60);
ctx.restore();

const png = canvas.toBuffer("image/png");
const pdf = await PDFDocument.create();
const img = await pdf.embedPng(png);
const page = pdf.addPage([595.28, 841.89]); // A4 en puntos
page.drawImage(img, { x: 0, y: 0, width: 595.28, height: 841.89 });
mkdirSync("samples", { recursive: true });
writeFileSync("samples/contrato-escaneado.pdf", await pdf.save());
console.log("samples/contrato-escaneado.pdf generado (solo imagen, sin texto)");
