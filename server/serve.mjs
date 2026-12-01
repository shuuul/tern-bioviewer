#!/usr/bin/env node
// tern-bioviewer viewer server.
//
// A single process is the hub between the Luau plugin block and the Mol*
// viewer page:
//
//   GET  /            → the studio viewer page (React + MolStudio)
//   GET  /classic     → the classic Mol* viewer page
//   GET  /file?path=  → a local file's bytes for the viewer (Mol* parses them)
//   GET  /api/cmd     → long-poll: the next load command for the viewer
//   POST /api/event   → viewer reports (ready, loadResult, error, objects…)
//   POST /api/load    → block enqueues a load  {path? | db, accession?}
//   POST /api/save    → viewer posts image bytes; written under the save dir
//   GET  /api/state   → block polls: viewer state + loaded objects + events
//
// Loopback only, no deps, no websockets: remote access goes through
// server/tunnel.mjs (ssh -W), so the listener never needs to leave the
// machine, and the viewer polls /api/cmd with a 30 s long-poll so commands
// land fast without a socket. When spawned by server/launch.mjs it reports
// {port, token} over IPC; it never logs the token.

import { createServer } from "node:http";
import { createReadStream, statSync, existsSync, writeFileSync, mkdirSync } from "node:fs";
import { extname, basename, resolve, join } from "node:path";
import { homedir } from "node:os";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
const DIST = resolve(fileURLToPath(new URL("../viewer/dist", import.meta.url)));
const SAVE_DIR =
  process.env.BIOVIEWER_SAVE_DIR ||
  join(process.env.TERN_PLUGIN_DATA || join(homedir(), ".local/state/tern/plugin-data/bioviewer"), "exports");
const PORT = Number(process.env.BIOVIEWER_PORT || 0); // 0: pick a free port
// /api/* and /file mutate state or read arbitrary local files, so the token
// keeps them private even though the port is loopback: pages on other
// origins can't guess it. BIOVIEWER_TOKEN is for `npm run serve` dev runs;
// launched instances always get a fresh one, passed back over IPC.
const TOKEN = process.env.BIOVIEWER_TOKEN || randomBytes(16).toString("hex");

function authorized(req, url) {
  return url.searchParams.get("token") === TOKEN || req.headers["x-bioviewer-token"] === TOKEN;
}
const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".map": "application/json",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
};

// --- command queue: block → viewer ----------------------------------------
/** @type {{seq:number, body:object}[]} */
const queue = [];
/** @type {((cmd:object)=>void)[]} */
const waiters = [];
let seq = 0;

/** requestId → human label, so loadResult can log what actually loaded. */
const labels = new Map();

function enqueue(body) {
  const cmd = { seq: ++seq, ...body };
  queue.push(cmd);
  for (const w of waiters.splice(0)) w(cmd);
}

function nextCommand(after, answer) {
  const found = queue.find((c) => c.seq > after);
  if (found) return answer(found);
  const timer = setTimeout(() => {
    const k = waiters.indexOf(onCmd);
    if (k >= 0) waiters.splice(k, 1);
    answer(null);
  }, 30000);
  const onCmd = (cmd) => {
    clearTimeout(timer);
    answer(cmd);
  };
  waiters.push(onCmd);
}

// --- viewer state: viewer → block ------------------------------------------
const state = {
  ready: false, // a viewer page is up and reported ready
  page: null, // "studio" | "classic"
  busy: false,
  objects: [], // [{id,label,kind}] as reported by the viewer
  events: [], // ring buffer of {at, level, text} for the block's log
  lastError: null,
};

function report(level, text) {
  state.events.push({ at: Date.now(), level, text });
  if (state.events.length > 200) state.events.shift();
}

function readBody(req) {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    let bytes = 0;
    req.on("data", (c) => {
      bytes += c.length;
      if (bytes > 512 * 1024 * 1024) {
        req.destroy(new Error("request body too large"));
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolvePromise(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(body);
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  const path = url.pathname;
  try {
    // ---- viewer pages and static assets ----
    if (req.method === "GET" && (path === "/" || path === "/index.html")) {
      return sendFile(res, join(DIST, "index.html"), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && (path === "/classic" || path === "/classic.html")) {
      return sendFile(res, join(DIST, "classic.html"), "text/html; charset=utf-8");
    }
    if (req.method === "GET" && path.startsWith("/assets/")) {
      const file = join(DIST, decodeURIComponent(path));
      if (!file.startsWith(DIST)) return json(res, 403, { error: "bad path" });
      return sendFile(res, file);
    }

    if ((path === "/file" || path.startsWith("/api/")) && !authorized(req, url)) {
      return json(res, 403, { error: "bad token" });
    }

    // ---- local file bytes for the viewer ----
    if (req.method === "GET" && path === "/file") {
      const p = url.searchParams.get("path");
      if (!p) return json(res, 400, { error: "path required" });
      const abs = resolve(p);
      if (!existsSync(abs)) return json(res, 404, { error: "not found: " + abs });
      const st = statSync(abs);
      const gz = abs.endsWith(".gz");
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": st.size,
        "x-file-name": encodeURIComponent(basename(abs)),
        "x-file-gzipped": gz ? "1" : "0",
      });
      return createReadStream(abs).pipe(res);
    }

    // ---- APIs ----
    if (req.method === "GET" && path === "/api/ping") {
      return json(res, 200, { ok: true, version: 1 });
    }
    if (req.method === "GET" && path === "/api/cmd") {
      return nextCommand(Number(url.searchParams.get("after") || 0), (cmd) => json(res, 200, { cmd }));
    }
    if (req.method === "GET" && path === "/api/state") {
      return json(res, 200, state);
    }
    if (req.method === "POST" && path === "/api/load") {
      const body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      // The block sends `loadCommand` (the Mol* command) next to `command`
      // ("loadFile"); the viewer expects the Mol* command under `command`.
      const load = { ...body };
      if (load.loadCommand) {
        load.command = load.loadCommand;
        delete load.loadCommand;
      }
      const label = body.label || body.accession || body.path || "load";
      if (typeof load.requestId !== "string" || !load.requestId) load.requestId = `srv-${seq + 1}`;
      labels.set(load.requestId, label);
      if (labels.size > 100) labels.delete(labels.keys().next().value);
      enqueue({ command: "load", load });
      report("info", `queued: ${label}`);
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && path === "/api/event") {
      const ev = JSON.parse((await readBody(req)).toString("utf8") || "{}");
      applyEvent(ev);
      return json(res, 200, { ok: true });
    }
    if (req.method === "POST" && path === "/api/save") {
      const name = decodeURIComponent(String(req.headers["x-file-name"] || "bioviewer.png"));
      const data = await readBody(req);
      mkdirSync(SAVE_DIR, { recursive: true });
      const out = join(SAVE_DIR, name.replace(/[^\w.\- ()[\]]/g, "_"));
      writeFileSync(out, data);
      report("info", `saved ${name} → ${out}`);
      return json(res, 200, { ok: true, path: out });
    }

    json(res, 404, { error: "no route: " + path });
  } catch (err) {
    json(res, 500, { error: String(err?.message || err) });
  }
});

function applyEvent(ev) {
  switch (ev.command) {
    case "ready":
      state.ready = true;
      if (typeof ev.page === "string") state.page = ev.page;
      report("info", `viewer ready (${state.page || "?"})`);
      break;
    case "loadResult": {
      if (typeof ev.page === "string") state.page = ev.page;
      const label = ev.label || labels.get(ev.requestId);
      if (ev.success) {
        state.lastError = null;
        report("info", `loaded: ${label || "?"}`);
      } else {
        state.lastError = ev.error;
        report("error", `load failed${label ? ` (${label})` : ""}: ${ev.error}`);
      }
      labels.delete(ev.requestId);
      break;
    }
    case "objects":
      // Full replacement: the viewer posts its whole snapshot object list.
      state.objects = Array.isArray(ev.objects) ? ev.objects : [];
      break;
    case "error":
      state.lastError = ev.error;
      report("error", ev.error);
      break;
    case "startupFailed":
      state.ready = false;
      state.lastError = ev.error;
      report("error", "viewer startup failed: " + ev.error);
      break;
    case "info":
      report("info", ev.info);
      break;
  }
}

function sendFile(res, file, mime) {
  if (!existsSync(file)) {
    return json(res, 404, { error: "missing: " + file + " — run npm run build" });
  }
  const type = mime || MIME[extname(file).toLowerCase()] || "application/octet-stream";
  res.writeHead(200, { "content-type": type });
  createReadStream(file).pipe(res);
}

// Everything binds loopback only; remote panes come in through the SSH
// tunnel, which terminates on this machine's loopback anyway.
server.on("error", (err) => {
  console.error(`bioviewer-server: cannot bind 127.0.0.1:${PORT}: ${err?.message || err}`);
  process.exit(1);
});
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => {
    server.close();
    process.exit(0);
  });
}
server.listen(PORT, "127.0.0.1", () => {
  const { port } = server.address();
  // The launcher waits for this IPC line; standalone runs get a plain log.
  // The token goes over IPC/env only — never into the log file.
  if (process.send) process.send({ ready: true, port, token: TOKEN });
  console.log(`bioviewer-server listening on 127.0.0.1 port ${port}`);
});
