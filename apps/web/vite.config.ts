/// <reference types="vitest/config" />
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { defineConfig } from "vite";

// The backend (apps/server) owns all data and auth. In dev, Vite proxies
// same-origin /api to it so the session cookie stays first-party and
// SameSite=Strict. Override with AICOMMANDER_API=http://host:port.
const api = process.env.AICOMMANDER_API ?? "http://127.0.0.1:8787";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: { "/api": { target: api, changeOrigin: false, ws: false } },
  },
  preview: { host: "127.0.0.1", port: 4173, proxy: { "/api": { target: api } } },
  build: { sourcemap: true, target: "es2022" },
  test: {
    environment: "jsdom",
    include: ["test/**/*.test.{ts,tsx}"],
    setupFiles: ["test/setup.ts"],
  },
});
