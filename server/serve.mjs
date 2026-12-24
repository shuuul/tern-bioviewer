// Loopback HTTP server for BioViewer.
//
// Two modes:
//   - Single-file mode (BIOVIEWER_FILE set): serves one file fixed at launch
//     (used by standalone transport and legacy fallback blocks).
//   - Shared workspace mode (BIOVIEWER_MODE=workspace): one long-lived server
//     per host on a stable loopback port (default 47831) so browser disk cache
//     reuses fingerprinted app.js/app.css across opens and Tern tabs, while
//     multiple Browser-block viewers receive new files live over long-poll.
import { createServer } from "node:http";
import { constants, existsSync, readFileSync } from "node:fs";
import { mkdir, open, readdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, resolve, join, sep } from "node:path";
import { homedir } from "node:os";
import { createHash, randomBytes } from "node:crypto";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { constants as zlibConstants, createBrotliCompress, createGzip } from "node:zlib";

const DIST = fileURLToPath(new URL("../viewer/dist", import.meta.url));
const ASSETS = join(DIST, "assets");
const SAVE_DIR = process.env.BIOVIEWER_SAVE_DIR ||
  join(process.env.TERN_PLUGIN_DATA || join(homedir(), ".local/state/tern/plugin-data/bioviewer"), "exports");
const WORKSPACE_MODE = process.env.BIOVIEWER_MODE === "workspace";
const PREFERRED_PORT = Number(process.env.BIOVIEWER_PORT || (WORKSPACE_MODE ? 47831 : 0));
const PREVIEW_IDLE_MS = Number(process.env.BIOVIEWER_PREVIEW_IDLE_MS || 0);
const TOKEN = process.env.BIOVIEWER_TOKEN || randomBytes(16).toString("hex");
const FILE_GZIP_MIN_BYTES = 16 * 1024;
const ASSET_COMPRESS_MIN_BYTES = 1024;
const LONG_POLL_MS = 25_000;
const COMPRESSIBLE_ASSET_EXTS = new Set([".html", ".js", ".css", ".wasm", ".svg"]);

const BUILD_HASH = (() => {
  try {
    return createHash("sha256").update(readFileSync(join(DIST, "index.html"))).digest("hex").slice(0, 12);
  } catch {
    return "dev";
  }
})();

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

function describeFile(filePath) {
  if (typeof filePath !== "string" || !isAbsolute(filePath)) {
    return { error: "File path must be absolute" };
  }
  const fileName = basename(filePath);
  const alreadyGzipped = extname(fileName).toLowerCase() === ".gz";
  const name = alreadyGzipped ? fileName.slice(0, -3) : fileName;
  const isSfCif = name.toLowerCase().endsWith(".sf.cif");
  const extension = isSfCif ? ".sf.cif" : extname(name);
  const format = isSfCif ? "sfcif" : FORMATS.get(extension.slice(1).toLowerCase());
  if (!format) {
    return { error: `unsupported file type: ${fileName}` };
  }
  const label = name.slice(0, -extension.length);
  return { path: filePath, format, label, alreadyGzipped };
}

let singleFile = null;
if (!WORKSPACE_MODE) {
  const filePath = process.env.BIOVIEWER_FILE;
  const info = describeFile(filePath);
  if (info.error) {
    console.error(`bioviewer-server: ${info.error}`);
    process.exit(1);
  }
  singleFile = info;
}

// Workspace mode registries: strictly allowlisted file IDs and per-viewer queues.
let nextFileSeq = 0;
const registeredFiles = new Map();
/** @type {Map<string, { queue: any[], waiter: ((files: any[]) => void) | null, lastSeen: number, state: { loaded: boolean, error: string | null } }>} */
const viewers = new Map();

function getOrCreateViewer(viewerId) {
  let viewer = viewers.get(viewerId);
  if (!viewer) {
    viewer = { queue: [], waiter: null, lastSeen: Date.now(), state: { loaded: false, error: null } };
    viewers.set(viewerId, viewer);
  }
  return viewer;
}

function enqueueForViewer(viewerId, fileInfo) {
  const id = `f${++nextFileSeq}-${randomBytes(6).toString("hex")}`;
  registeredFiles.set(id, fileInfo);
  const entry = { id, format: fileInfo.format, label: fileInfo.label };
  const viewer = getOrCreateViewer(viewerId);
  const active = viewer.waiter !== null || (Date.now() - viewer.lastSeen < 35_000 && viewer.state.loaded);
  if (viewer.waiter) {
    const wake = viewer.waiter;
    viewer.waiter = null;
    wake([entry]);
  } else {
    viewer.queue.push(entry);
  }
  return { entry, active };
}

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

async function sendAsset(req, res, assetPath, url) {
  const ext = extname(assetPath);
  const immutable = url.searchParams.has("v");
  const cacheControl = immutable ? "public, max-age=31536000, immutable" : "public, max-age=3600";
  const contentType = MIME_TYPES[ext] ?? "application/octet-stream";

  // Serve build-time precompressed .br / .gz directly (0 ms CPU + exact Content-Length).
  const accept = String(req.headers["accept-encoding"] || "").toLowerCase();
  if (COMPRESSIBLE_ASSET_EXTS.has(ext)) {
    if (/\bbr\b/.test(accept) && existsSync(`${assetPath}.br`)) {
      return await sendFile(req, res, `${assetPath}.br`, () => ({
        compress: null,
        "content-type": contentType,
        "content-encoding": "br",
        vary: "accept-encoding",
        "cache-control": cacheControl,
      }));
    }
    if (/\bgzip\b/.test(accept) && existsSync(`${assetPath}.gz`)) {
      return await sendFile(req, res, `${assetPath}.gz`, () => ({
        compress: null,
        "content-type": contentType,
        "content-encoding": "gzip",
        vary: "accept-encoding",
        "cache-control": cacheControl,
      }));
    }
  }

  return await sendFile(req, res, assetPath, (size) => {
    const encoding = negotiateAssetEncoding(req, ext, size);
    return {
      compress: encoding,
      "content-type": contentType,
      "cache-control": cacheControl,
      ...(encoding ? { "content-encoding": encoding, vary: "accept-encoding" } : {}),
    };
  });
}

async function streamRegisteredFile(req, res, fileInfo, url) {
  return await sendFile(req, res, fileInfo.path, (size) => {
    const gzip = !fileInfo.alreadyGzipped && url.searchParams.get("gzip") === "1" && size >= FILE_GZIP_MIN_BYTES;
    return {
      compress: gzip ? "gzip" : null,
      "content-type": "application/octet-stream",
      "cache-control": "no-store",
      "x-file-format": fileInfo.format,
      "x-file-label": encodeURIComponent(fileInfo.label),
      "x-file-gzipped": fileInfo.alreadyGzipped || gzip ? "1" : "0",
    };
  });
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
      if (!asset.startsWith(ASSETS + sep) || asset.endsWith(".br") || asset.endsWith(".gz")) {
        return json(res, 403, { error: "Invalid asset path" });
      }
      return await sendAsset(req, res, asset, url);
    }

    const authorized = url.searchParams.get("token") === TOKEN || req.headers["x-bioviewer-token"] === TOKEN;
    if (!authorized) return json(res, 403, { error: "Invalid token" });

    if (req.method === "GET" && path === "/file" && singleFile) {
      renewPreview();
      return await streamRegisteredFile(req, res, singleFile, url);
    }
    if (req.method === "GET" && path.startsWith("/file/")) {
      renewPreview();
      const fileId = path.slice("/file/".length);
      const fileInfo = registeredFiles.get(fileId);
      if (!fileInfo) return json(res, 404, { error: "Unknown file id" });
      return await streamRegisteredFile(req, res, fileInfo, url);
    }
    if (req.method === "GET" && path === "/api/ping") {
      renewPreview();
      return json(res, 200, { ok: true, version: 1, ...(WORKSPACE_MODE ? { mode: "workspace", buildHash: BUILD_HASH } : {}) });
    }
    if (req.method === "GET" && path === "/api/state") {
      renewPreview();
      const viewerId = url.searchParams.get("viewer");
      if (viewerId) {
        const viewer = viewers.get(viewerId);
        return json(res, 200, viewer ? viewer.state : { loaded: false, error: null });
      }
      return json(res, 200, loadState);
    }
    if (req.method === "POST" && path === "/api/state") {
      renewPreview();
      const state = JSON.parse((await readBody(req)).toString("utf8"));
      if (typeof state?.loaded !== "boolean" || (state.error !== null && typeof state.error !== "string")) {
        return json(res, 400, { error: "Invalid load state" });
      }
      const viewerId = url.searchParams.get("viewer");
      if (viewerId) {
        const viewer = getOrCreateViewer(viewerId);
        viewer.lastSeen = Date.now();
        viewer.state = { loaded: state.loaded, error: state.error };
      } else {
        loadState = { loaded: state.loaded, error: state.error };
      }
      return json(res, 200, { ok: true });
    }

    // Workspace multi-viewer file dispatch + long-poll delivery.
    const viewerMatch = /^\/api\/viewers\/([A-Za-z0-9_-]+)\/(open|next|status)$/.exec(path);
    if (viewerMatch && WORKSPACE_MODE) {
      renewPreview();
      const [, viewerId, action] = viewerMatch;
      if (req.method === "POST" && action === "open") {
        const payload = JSON.parse((await readBody(req)).toString("utf8"));
        const info = describeFile(payload?.file);
        if (info.error) return json(res, 400, { error: info.error });
        const { entry, active } = enqueueForViewer(viewerId, info);
        return json(res, 200, { ok: true, file: entry, active });
      }
      if (req.method === "GET" && action === "status") {
        const viewer = viewers.get(viewerId);
        const active = Boolean(viewer && (viewer.waiter !== null || Date.now() - viewer.lastSeen < 35_000));
        return json(res, 200, { active, state: viewer ? viewer.state : { loaded: false, error: null } });
      }
      if (req.method === "GET" && action === "next") {
        const viewer = getOrCreateViewer(viewerId);
        viewer.lastSeen = Date.now();
        if (viewer.queue.length > 0) {
          const files = viewer.queue.splice(0, viewer.queue.length);
          return json(res, 200, { files });
        }
        // Replace any stale parked waiter for this viewerId.
        if (viewer.waiter) {
          viewer.waiter([]);
          viewer.waiter = null;
        }
        const files = await new Promise((resolvePoll) => {
          let settled = false;
          const finish = (items) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (viewer.waiter === finish) viewer.waiter = null;
            resolvePoll(items);
          };
          const timer = setTimeout(() => finish([]), LONG_POLL_MS);
          viewer.waiter = finish;
          req.once("close", () => finish([]));
        });
        viewer.lastSeen = Date.now();
        if (res.destroyed || res.writableEnded) return;
        return json(res, 200, { files });
      }
    }

    // Host file browser endpoints for MolStudio's built-in Server/Local file picker.
    if (req.method === "GET" && path === "/api/fs/ls" && WORKSPACE_MODE) {
      renewPreview();
      const requested = url.searchParams.get("path");
      const targetDir = requested && isAbsolute(requested) ? requested : homedir();
      const dirents = await readdir(targetDir, { withFileTypes: true });
      const entries = [];
      for (const entry of dirents) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const full = join(targetDir, entry.name);
        if (entry.isDirectory()) {
          entries.push({ name: entry.name, path: full, kind: "directory" });
        } else if (entry.isFile()) {
          const info = await stat(full).catch(() => null);
          entries.push({ name: entry.name, path: full, kind: "file", ...(info ? { size: info.size } : {}) });
        }
      }
      const parentDir = dirname(targetDir);
      return json(res, 200, { cwd: targetDir, parent: parentDir === targetDir ? null : parentDir, entries });
    }
    if (req.method === "GET" && path === "/api/fs/file" && WORKSPACE_MODE) {
      renewPreview();
      const requested = url.searchParams.get("path");
      if (!requested || !isAbsolute(requested)) return json(res, 400, { error: "Absolute path required" });
      const alreadyGz = requested.toLowerCase().endsWith(".gz");
      const acceptGzip = /\bgzip\b/i.test(String(req.headers["accept-encoding"] || ""));
      return await sendFile(req, res, requested, (size) => {
        const useGzip = !alreadyGz && acceptGzip && size >= FILE_GZIP_MIN_BYTES;
        return {
          compress: useGzip ? "gzip" : null,
          "content-type": "application/octet-stream",
          "cache-control": "no-store",
          ...(useGzip ? { "content-encoding": "gzip", vary: "accept-encoding" } : {}),
        };
      });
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

let retriedEphemeral = false;
server.on("error", (error) => {
  if (WORKSPACE_MODE && !retriedEphemeral && PREFERRED_PORT !== 0 && error.code === "EADDRINUSE") {
    retriedEphemeral = true;
    server.listen(0, "127.0.0.1");
    return;
  }
  console.error(`bioviewer-server: cannot bind 127.0.0.1:${PREFERRED_PORT}: ${error.message}`);
  process.exit(1);
});
for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => process.exit(0));
}
server.listen(PREFERRED_PORT, "127.0.0.1", () => {
  renewPreview();
  const { port } = server.address();
  if (process.send) process.send({ ready: true, port, token: TOKEN, buildHash: BUILD_HASH });
  console.log(`bioviewer-server listening on 127.0.0.1 port ${port}`);
});
