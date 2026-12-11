import { fileURLToPath, URL } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";


export default defineConfig({
  root: fileURLToPath(new URL("./desktop/renderer", import.meta.url)),
  base: "./",
  plugins: [react()],
  build: {
    outDir: fileURLToPath(new URL("./dist/renderer", import.meta.url)),
    // dist/renderer also contains generated file-icons outside Vite's assets directory.
    emptyOutDir: false,
    // Lightning CSS, Vite's CSS minifier, keeps only the last of `backdrop-filter` and `-webkit-backdrop-filter`
    // when both are written, and Electron's Chromium ignores the prefixed one, so those glass surfaces lost
    // their blur in the packaged app. The CSS loads from disk, so it ships unminified.
    cssMinify: false,
  },
});
