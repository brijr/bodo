import { resolve } from "node:path";
import { defineConfig } from "electron-vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  main: {
    resolve: { alias: { "@shared": resolve("src/shared") } },
    // Electron's built-in unpatched fs (used to stat app.asar as a real file); provided at runtime.
    build: { rolldownOptions: { external: ["original-fs"] } },
  },
  preload: {
    resolve: { alias: { "@shared": resolve("src/shared") } },
  },
  renderer: {
    resolve: { alias: { "@shared": resolve("src/shared") } },
    plugins: [react()],
  },
});
