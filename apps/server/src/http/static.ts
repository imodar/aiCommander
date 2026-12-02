import { constants } from "node:fs";
import { open, realpath } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";

/*
 * Serves the built frontend (apps/web/dist) from the same origin as the API,
 * so cookies stay SameSite=Strict and the CSP can be 'self' only. Files are
 * opened with O_NOFOLLOW and must resolve inside the build directory. Unknown
 * non-file paths fall back to index.html for client-side routing. Nothing
 * under /api/ is ever served from here.
 */

export const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self'",
  // The terminal (xterm.js DOM renderer) sets its own colours and sizes as inline styles. Scripts stay 'self' only.
  "style-src-elem 'self' 'unsafe-inline'",
  "style-src-attr 'unsafe-inline'",
  "img-src 'self' data:",
  "font-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'self'",
  "frame-ancestors 'none'",
].join("; ");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
};

const MAX_FILE = 8 * 1024 * 1024;

async function readInside(root: string, rel: string): Promise<Buffer | null> {
  const abs = path.resolve(root, `.${path.posix.normalize(`/${rel}`)}`);
  if (abs !== root && !abs.startsWith(root + path.sep)) return null;
  let fh;
  try {
    fh = await open(abs, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_FILE) return null;
    return await fh.readFile();
  } finally {
    await fh.close();
  }
}

export async function registerStatic(app: FastifyInstance, distDir: string): Promise<void> {
  const root = await realpath(distDir);
  const index = await readInside(root, "index.html");
  if (!index) throw new Error(`web build has no index.html: ${distDir}`);

  app.route({
    method: ["GET", "HEAD"],
    url: "/*",
    handler: async (req, reply) => {
      const p = (req.params as { "*": string })["*"] ?? "";
      // Unknown API paths must stay API 404s, never the SPA shell.
      if (p === "api" || p.startsWith("api/")) {
        return reply.status(404).send({ error: { code: "not_found", message: "no such route", retryable: false } });
      }
      const ext = path.posix.extname(p);
      const file = p && ext ? await readInside(root, p) : null;
      if (p && ext && !file) {
        return reply.status(404).type("text/plain; charset=utf-8").send("not found");
      }
      const body = file ?? index;
      const type = file ? (TYPES[ext] ?? "application/octet-stream") : TYPES[".html"]!;
      reply.header("content-security-policy", PAGE_CSP);
      // Vite fingerprints everything under assets/; the shell must always revalidate.
      reply.header("cache-control", file && p.startsWith("assets/") ? "public, max-age=31536000, immutable" : "no-cache");
      return reply.type(type).send(body);
    },
  });
}
