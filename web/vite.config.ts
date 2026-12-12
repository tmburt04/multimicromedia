import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { existsSync, readFileSync } from "node:fs";

const cspPath = new URL("./.generated/csp.txt", import.meta.url);

export default defineConfig({
  plugins: [react()],
  build: { target: "es2022", sourcemap: false, assetsInlineLimit: 0 },
  worker: { format: "es" },
  preview: {
    headers: existsSync(cspPath)
      ? { "Content-Security-Policy": readFileSync(cspPath, "utf8").trim() }
      : {},
  },
});
