// Local stand-in for hosting + Supabase: serves the app's files and answers
// /auth/v1/* (accounts) and /rest/v1/rpc/* from an in-memory Postgres running the real schema.
// Start with: npm run dev   (data resets every time it restarts)
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeSupabase } from "./fake-supabase.mjs";
import { createDatabase } from "./pg.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const PORT = Number(process.env.PORT) || 4173;
const HOST = "127.0.0.1";
const MAX_BODY_BYTES = 64 * 1024;
const API_PREFIXES = ["/rest/v1/", "/auth/v1/"];
const DEV_KEY = "dev-key";
const TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
});
// Only the app itself is served; tests, tooling and dependencies stay private.
const PUBLIC = [/^index\.html$/, /^styles\.css$/, /^sw\.js$/, /^manifest\.webmanifest$/, /^js\//, /^icons\//];
const DEV_CONFIG = `export const CONFIG = Object.freeze({ supabaseUrl: location.origin, supabaseKey: "${DEV_KEY}" });\n`;

const supabase = createFakeSupabase(await createDatabase(), { anonKey: DEV_KEY });

function send(res, status, type, body) {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}
const sendJson = (res, status, value) => send(res, status, TYPES[".json"], JSON.stringify(value));

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error("too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function handleApi(req, res) {
  const { status, body } = await supabase.handle({
    method: req.method, path: req.url, headers: req.headers, body: await readBody(req),
  });
  if (body === null) {
    res.writeHead(status, { "Cache-Control": "no-store" });
    return res.end();
  }
  return sendJson(res, status, body);
}

async function handleFile(res, pathname) {
  const relative = normalize(decodeURIComponent(pathname)).replace(/^[/\\]+/, "") || "index.html";
  if (relative === "config.js") return send(res, 200, TYPES[".js"], DEV_CONFIG);
  const allowed = !relative.split(sep).includes("..") && PUBLIC.some((rule) => rule.test(relative.split(sep).join("/")));
  if (!allowed) return send(res, 404, "text/plain; charset=utf-8", "Not found");
  try {
    const body = await readFile(join(ROOT, relative));
    return send(res, 200, TYPES[extname(relative)] || "application/octet-stream", body);
  } catch {
    return send(res, 404, "text/plain; charset=utf-8", "Not found");
  }
}

const server = createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, `http://${HOST}:${PORT}`);
    if (API_PREFIXES.some((prefix) => pathname.startsWith(prefix))) return await handleApi(req, res);
    if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "text/plain; charset=utf-8", "Method not allowed");
    return await handleFile(res, pathname);
  } catch {
    return send(res, 500, "text/plain; charset=utf-8", "Server error");
  }
});

server.listen(PORT, HOST, () => {
  process.stdout.write(`Water Pact dev server: http://localhost:${PORT}\n`);
});
