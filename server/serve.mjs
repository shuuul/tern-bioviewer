// One source file per loopback server. Tern forwards HTTP to the WebView
// over its existing remote connection.
import { createServer } from "node:http";
import { constants } from "node:fs";
import { mkdir, open, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, resolve, join, sep } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { constants as zlibConstants, createBrotliCompress, createGzip } from "node:zlib";

const DIST = fileURLToPath(new URL("../viewer/dist", import.meta.url));
const ASSETS = join(DIST, "assets");
const SAVE_DIR = process.env.BIOVIEWER_SAVE_DIR ||
  join(process.env.TERN_PLUGIN_DATA || join(homedir(), ".local/state/tern/plugin-data/bioviewer"), "exports");
const PORT = Number(process.env.BIOVIEWER_PORT || 0);
const PREVIEW_IDLE_MS = Number(process.env.BIOVIEWER_PREVIEW_IDLE_MS || 0);
const TOKEN = process.env.BIOVIEWER_TOKEN || randomBytes(16).toString("hex");
const FILE_GZIP_MIN_BYTES = 16 * 1024;
const ASSET_COMPRESS_MIN_BYTES = 1024;
const COMPRESSIBLE_ASSET_EXTS = new Set([".html", ".js", ".css", ".wasm", ".svg"]);

const FORMATS = new Map(Object.entries({
  pdb: "pdb", ent: "pdb", cif: "mmcif", mmcif: "mmcif", mcif: "mmcif", bcif: "bcif",
  gro: "gro", xyz: "xyz", pqr: "pqr",
  mrc: "ccp4", map: "ccp4", ccp4: "ccp4",
  dsn6: "dsn6", brix: "dsn6", cube: "cube", cub: "cube", dx: "dx", dscif: "dscif",
  mtz: "mtz", sfcif: "sfcif", sf: "sfcif",
  sdf: "sdf", sd: "sdf", mol: "mol", mol2: "mol2", pdbqt: "pdbqt",
  cmm: "cmm", pse: "pse",
}));
const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

const filePath = process.env.BIOVIEWER_FILE;
if (!filePath || !isAbsolute(filePath)) {
  console.error("bioviewer-server: BIOVIEWER_FILE must be an absolute file path");
  process.exit(1);
}
const fileName = basename(filePath);
const alreadyGzipped = extname(fileName).toLowerCase() === ".gz";
const name = alreadyGzipped ? fileName.slice(0, -3) : fileName;
const isSfCif = name.toLowerCase().endsWith(".sf.cif");
const extension = isSfCif ? ".sf.cif" : extname(name);
const format = isSfCif ? "sfcif" : FORMATS.get(extension.slice(1).toLowerCase());
if (!format) {
  console.error(`bioviewer-server: unsupported file type: ${fileName}`);
  process.exit(1);
}
const label = name.slice(0, -extension.length);

let previewExpiry;
let shutdownTimer;
function renewPreview() {
  if (shutdownTimer) {
    clearTimeout(shutdownTimer);
    shutdownTimer = undefined;
  }
  if (!PREVIEW_IDLE_MS) return;
  clearTimeout(previewExpiry);
  previewExpiry = setTimeout(() => process.exit(0), PREVIEW_IDLE_MS);
}

let loadState = { loaded: false, error: null };

function readBody(req) {
  return new Promise((resolveBody, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on("data", (chunk) => {
      bytes += chunk.length;
      if (bytes > 512 * 1024 * 1024) {
        req.destroy(new Error("request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolveBody(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function json(res, status, body) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function negotiateAssetEncoding(req, ext, size) {
  if (size < ASSET_COMPRESS_MIN_BYTES || !COMPRESSIBLE_ASSET_EXTS.has(ext)) return null;
  const accept = String(req.headers["accept-encoding"] || "").toLowerCase();
  if (/\bbr\b/.test(accept)) return "br";
  if (/\bgzip\b/.test(accept)) return "gzip";
  return null;
}

async function sendFile(req, res, path, headers) {
  // Open first so a disappeared file gets an HTTP error, and use one handle
  // for both size and content. O_NONBLOCK lets us reject special files.
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile()) {
      json(res, 400, { error: "Not a regular file: " + basename(path) });
      return;
    }
    const { compress, ...responseHeaders } = headers(info.size);
    res.writeHead(200, { ...responseHeaders, ...(compress ? {} : { "content-length": info.size }) });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    const stream = handle.createReadStream({ autoClose: false });
    if (compress === "br") {
      await pipeline(
        stream,
        createBrotliCompress({
          params: {
            [zlibConstants.BROTLI_PARAM_QUALITY]: 6,
            [zlibConstants.BROTLI_PARAM_SIZE_HINT]: info.size,
          },
        }),
        res,
      );
    } else if (compress === "gzip") {
      await pipeline(stream, createGzip({ level: 6 }), res);
    } else {
      await pipeline(stream, res);
    }
  } finally {
    await handle.close();
  }
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    if ((req.method === "GET" || req.method === "HEAD") && (path === "/" || path === "/index.html")) {
      renewPreview();
      return await sendFile(req, res, join(DIST, "index.html"), (size) => {
        const encoding = negotiateAssetEncoding(req, ".html", size);
        return {
          compress: encoding,
          "content-type": MIME_TYPES[".html"],
          "cache-control": "no-cache",
          ...(encoding ? { "content-encoding": encoding, vary: "accept-encoding" } : {}),
        };
      });
    }
    if ((req.method === "GET" || req.method === "HEAD") && path.startsWith("/assets/")) {
      renewPreview();
      const asset = resolve(DIST, "." + decodeURIComponent(path));
      if (!asset.startsWith(ASSETS + sep)) return json(res, 403, { error: "Invalid asset path" });
      const ext = extname(asset);
      return await sendFile(req, res, asset, (size) => {
        const encoding = negotiateAssetEncoding(req, ext, size);
        return {
          compress: encoding,
          "content-type": MIME_TYPES[ext] ?? "application/octet-stream",
          "cache-control": "public, max-age=3600",
          ...(encoding ? { "content-encoding": encoding, vary: "accept-encoding" } : {}),
        };
      });
    }

    const authorized = url.searchParams.get("token") === TOKEN || req.headers["x-bioviewer-token"] === TOKEN;
    if (!authorized) return json(res, 403, { error: "Invalid token" });

    if (req.method === "GET" && path === "/file") {
      renewPreview();
      return await sendFile(req, res, filePath, (size) => {
        const gzip = !alreadyGzipped && url.searchParams.get("gzip") === "1" && size >= FILE_GZIP_MIN_BYTES;
        return {
          compress: gzip ? "gzip" : null,
          "content-type": "application/octet-stream",
          "cache-control": "no-store",
          "x-file-format": format,
          "x-file-label": encodeURIComponent(label),
          "x-file-gzipped": alreadyGzipped || gzip ? "1" : "0",
        };
      });
    }
    if (req.method === "GET" && path === "/api/ping") {
      renewPreview();
      return json(res, 200, { ok: true, version: 1 });
    }
    if (req.method === "GET" && path === "/api/state") {
      renewPreview();
      return json(res, 200, loadState);
    }
    if (req.method === "POST" && path === "/api/state") {
      renewPreview();
      const state = JSON.parse((await readBody(req)).toString("utf8"));
      if (typeof state?.loaded !== "boolean" || (state.error !== null && typeof state.error !== "string")) {
        return json(res, 400, { error: "Invalid load state" });
      }
      loadState = { loaded: state.loaded, error: state.error };
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && path === "/api/save") {
      renewPreview();
      const name = decodeURIComponent(String(req.headers["x-file-name"] || "bioviewer.png"));
      const filename = name.replace(/[^\w.\- ()[\]]/g, "_");
      if (!filename || filename === "." || filename === "..") return json(res, 400, { error: "Invalid export name" });
      const data = await readBody(req);
      await mkdir(SAVE_DIR, { recursive: true });
      const out = join(SAVE_DIR, filename);
      await writeFile(out, data);
      return json(res, 200, { path: out });
    }
    if (req.method === "POST" && path === "/api/shutdown") {
      const delayMs = Math.min(30000, Math.max(0, Number(url.searchParams.get("delay") || 0) || 0));
      if (delayMs > 0) {
        clearTimeout(shutdownTimer);
        shutdownTimer = setTimeout(() => process.exit(0), delayMs);
      } else {
        res.once("finish", () => process.exit(0));
      }
      return json(res, 200, { ok: true });
    }

    json(res, 404, { error: "Unknown route" });
  } catch (error) {
    if (res.destroyed) return;
    if (res.headersSent) return res.destroy(error);
    const status = error.code === "ENOENT" || error.code === "ENOTDIR" ? 404 :
      error instanceof SyntaxError || error instanceof URIError ? 400 : 500;
    json(res, status, { error: error.message });
  }
});

server.on("error", (error) => {
  console.error(`bioviewer-server: cannot bind 127.0.0.1:${PORT}: ${error.message}`);
  process.exit(1);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => process.exit(0));
}
server.listen(PORT, "127.0.0.1", () => {
  renewPreview();
  const { port } = server.address();
  if (process.send) process.send({ ready: true, port, token: TOKEN });
  console.log(`bioviewer-server listening on 127.0.0.1 port ${port}`);
});
