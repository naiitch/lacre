import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Renderizar páginas para OCR y firmar con claves reales puede pasar de los 5 s por
    // defecto en una máquina cargada (p. ej. con Ollama analizando o en la CI).
    testTimeout: 30_000,
  },
});
