/**
 * Analiza un PDF: npm run analyze -- ruta/al.pdf
 * Por defecto usa Ollama en local (gratis). EXTRACTOR=claude usa la API de pago.
 */
import { existsSync, readFileSync } from "node:fs";
import { analyzeDocument, createExtractor } from "../src/analysis.js";
import { DocumentTextReader, ocrConfig, tesseractRecognizer } from "../src/ocr.js";

// Carga .env (ignorado por git) si existe.
if (existsSync(".env")) process.loadEnvFile(".env");

const path = process.argv[2];
if (!path) {
  console.error("Uso: npm run analyze -- ruta/al.pdf");
  process.exit(1);
}

const recognizer = tesseractRecognizer(ocrConfig());
const reader = new DocumentTextReader(ocrConfig(), recognizer);
const extractor = createExtractor(process.env, reader);
if (!extractor) {
  console.error("EXTRACTOR=claude requiere ANTHROPIC_API_KEY.");
  process.exit(1);
}

const started = Date.now();
const result = await analyzeDocument(extractor, readFileSync(path), reader);
await recognizer.terminate();
console.log(JSON.stringify(result, null, 2));
console.error(`\n${((Date.now() - started) / 1000).toFixed(1)} s`);
