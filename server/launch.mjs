#!/usr/bin/env node
// tern-bioviewer daemon launcher.
//
// Finite CLI: reads one JSON job from stdin, starts (or reuses) a detached
// long-lived child, prints {"port","token"} on stdout and exits.
//
//   {"mode":"workspace","dataDir":P}
//     → reuses running shared workspace server if buildHash matches, else
//       starts node server/serve.mjs in workspace mode on a stable port
//   {"mode":"serve","dataDir":P,"file":F,"preview":true?}
//     → node server/serve.mjs, stdout {port, token}
//   {"mode":"tunnel","target":T,"port":P,"token":K,"dataDir":D}
//     → node server/tunnel.mjs, stdout {port, token}

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const READY_TIMEOUT_MS = Number(process.env.BIOVIEWER_READY_TIMEOUT_MS || 20000);
const DIST_INDEX = fileURLToPath(new URL("../viewer/dist/index.html", import.meta.url));

function fail(message) {
  console.error(`bioviewer-launch: ${message}`);
  process.exit(1);
}

if (Number.parseInt(process.versions.node, 10) < 24) {
  fail("Node.js 24 or later is required. Set BIOVIEWER_NODE or update node.path.");
}

function currentBuildHash() {
  try {
    return createHash("sha256").update(readFileSync(DIST_INDEX)).digest("hex").slice(0, 12);
  } catch {
    return "dev";
  }
}

function httpJson(port, token, path, method = "GET") {
  return new Promise((resolveReq) => {
    const req = request(
      { host: "127.0.0.1", port, path, method, headers: { "x-bioviewer-token": token }, timeout: 1500 },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          try {
            resolveReq({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
          } catch {
            resolveReq(null);
          }
        });
      },
    );
    req.on("timeout", () => { req.destroy(); resolveReq(null); });
    req.on("error", () => resolveReq(null));
    req.end();
  });
}

function readStdin() {
  return new Promise((resolvePromise, reject) => {
    const chunks = [];
    process.stdin.on("data", (c) => chunks.push(c));
    process.stdin.on("end", () => resolvePromise(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

let job;
try {
  job = JSON.parse((await readStdin()).trim() || "null");
} catch (err) {
  fail(`cannot parse stdin as JSON (${err.message}) — expected {"mode":"workspace"|"serve"|"tunnel",…}`);
}
if (job === null || typeof job !== "object") {
  fail('stdin must be a JSON object, e.g. {"mode":"workspace","dataDir":"…"}');
}

let script;
const env = { ...process.env };
let label;
let workspaceStateFile = null;

if (job.mode === "workspace") {
  if (typeof job.dataDir !== "string" || !job.dataDir) {
    fail('"workspace" mode requires "dataDir"');
  }
  mkdirSync(job.dataDir, { recursive: true });
  workspaceStateFile = join(job.dataDir, "workspace.json");
  const expectedHash = currentBuildHash();
  if (existsSync(workspaceStateFile)) {
    try {
      const saved = JSON.parse(readFileSync(workspaceStateFile, "utf8"));
      if (Number.isInteger(saved?.port) && typeof saved?.token === "string") {
        const ping = await httpJson(saved.port, saved.token, "/api/ping");
        if (ping && ping.status === 200 && ping.body?.ok === true && ping.body?.mode === "workspace") {
          if (ping.body.buildHash === expectedHash) {
            console.log(JSON.stringify({ port: saved.port, token: saved.token }));
            process.exit(0);
          }
          // Bundle changed after an upgrade: retire the old workspace daemon so the new one reclaims the stable port.
          await httpJson(saved.port, saved.token, "/api/shutdown", "POST");
          await new Promise((r) => setTimeout(r, 150));
        }
      }
    } catch {}
  }
  script = "serve.mjs";
  label = "workspace";
  env.BIOVIEWER_MODE = "workspace";
  env.TERN_PLUGIN_DATA = job.dataDir;
  delete env.BIOVIEWER_FILE;
  delete env.BIOVIEWER_PREVIEW_IDLE_MS;
} else if (job.mode === "serve") {
  if (typeof job.dataDir !== "string" || !job.dataDir) fail('"serve" mode requires "dataDir": directory for server.log and server.pid');
  if (typeof job.file !== "string" || !isAbsolute(job.file)) fail('"serve" mode requires an absolute "file" path');
  script = "serve.mjs";
  label = "server";
  env.BIOVIEWER_FILE = job.file;
  delete env.BIOVIEWER_MODE;
  if (job.preview === true) {
    env.TERN_PLUGIN_DATA = job.dataDir;
    env.BIOVIEWER_PREVIEW_IDLE_MS ??= "60000";
    delete env.BIOVIEWER_PORT;
    delete env.BIOVIEWER_TOKEN;
  }
} else if (job.mode === "tunnel") {
  if (typeof job.target !== "string" || !job.target) fail('"tunnel" mode requires "target": ssh host or config alias');
  if (!Number.isInteger(job.port) || job.port <= 0 || job.port > 65535) {
    fail('"tunnel" mode requires "port": the remote server\'s TCP port');
  }
  if (typeof job.token !== "string" || !job.token) fail('"tunnel" mode requires "token": the remote server\'s /api token');
  if (typeof job.dataDir !== "string" || !job.dataDir) fail('"tunnel" mode requires "dataDir": directory for tunnel.log and tunnel.pid');
  script = "tunnel.mjs";
  label = "tunnel";
  env.BIOVIEWER_SSH_TARGET = job.target;
  env.BIOVIEWER_REMOTE_PORT = String(job.port);
  env.BIOVIEWER_TOKEN = job.token;
} else {
  fail(`unknown mode ${JSON.stringify(job.mode)} — expected "workspace", "serve", or "tunnel"`);
}

mkdirSync(job.dataDir, { recursive: true });
const logFile = join(job.dataDir, `${label}.log`);
const logFd = openSync(logFile, "a");

const scriptPath = fileURLToPath(new URL(`./${script}`, import.meta.url));
const child = spawn(process.execPath, [scriptPath], {
  detached: true,
  env,
  stdio: ["ignore", logFd, logFd, "ipc"],
});
closeSync(logFd);

const ready = new Promise((resolvePromise, reject) => {
  const timer = setTimeout(() => {
    reject(new Error(`${script} did not report ready within ${READY_TIMEOUT_MS / 1000}s — see ${logFile}`));
  }, READY_TIMEOUT_MS);
  const settle = (fn, value) => {
    clearTimeout(timer);
    fn(value);
  };
  child.on("message", (msg) => {
    if (msg && msg.ready === true && Number.isInteger(msg.port) && typeof msg.token === "string") {
      settle(resolvePromise, { port: msg.port, token: msg.token, buildHash: msg.buildHash });
    }
  });
  child.on("error", (err) => settle(reject, new Error(`cannot spawn ${script}: ${err.message}`)));
  child.on("exit", (code) => settle(reject, new Error(`${script} exited before reporting ready (code ${code}) — see ${logFile}`)));
});

try {
  const { port, token, buildHash } = await ready;
  if (workspaceStateFile) {
    writeFileSync(workspaceStateFile, JSON.stringify({ pid: child.pid, port, token, buildHash }));
  } else if (job.preview !== true) {
    writeFileSync(join(job.dataDir, `${label}.pid`), String(child.pid));
  }
  console.log(JSON.stringify({ port, token }));
  child.disconnect();
  child.unref();
  process.exit(0);
} catch (err) {
  try {
    child.kill("SIGTERM");
  } catch {}
  let tail = "";
  try {
    const log = readFileSync(logFile, "utf8").trim().split("\n");
    tail = log.slice(-10).join("\n").trim();
  } catch {}
  fail(`${err.message}${tail ? `\n── ${logFile} ──\n${tail}` : ""}`);
}
