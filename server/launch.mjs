#!/usr/bin/env node
// tern-bioviewer daemon launcher.
//
// Finite CLI: reads one JSON job from stdin, starts a detached long-lived
// child, waits for it to report ready over IPC, prints {"port","token"} on
// stdout and exits. The child survives (detached session, ignored stdio,
// unref'd handle) and keeps logging to <dataDir>/<mode>.log.
//
//   {"mode":"serve","dataDir":P,"file":F,"preview":true?}
//     → node server/serve.mjs, stdout {port, token}
//   {"mode":"tunnel","target":T,"port":P,"token":K,"dataDir":D}
//     → node server/tunnel.mjs, stdout {port, token} once an authenticated
//       /api/ping succeeds through the SSH tunnel
//
// Failures go to stderr with a non-zero exit. The child's recent log tail is
// appended so the caller sees the actionable line, not just "exited".

import { spawn } from "node:child_process";
import { mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

const READY_TIMEOUT_MS = Number(process.env.BIOVIEWER_READY_TIMEOUT_MS || 20000);

function fail(message) {
  console.error(`bioviewer-launch: ${message}`);
  process.exit(1);
}

if (Number.parseInt(process.versions.node, 10) < 24) {
  fail("Node.js 24 or later is required. Set BIOVIEWER_NODE or update node.path.");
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
  fail(`cannot parse stdin as JSON (${err.message}) — expected {"mode":"serve"|"tunnel",…}`);
}
if (job === null || typeof job !== "object") fail('stdin must be a JSON object, e.g. {"mode":"serve","dataDir":"…","file":"…"}');

let script;
const env = { ...process.env };
let label;
if (job.mode === "serve") {
  if (typeof job.dataDir !== "string" || !job.dataDir) fail('"serve" mode requires "dataDir": directory for server.log and server.pid');
  if (typeof job.file !== "string" || !isAbsolute(job.file)) fail('"serve" mode requires an absolute "file" path');
  script = "serve.mjs";
  label = "server";
  env.BIOVIEWER_FILE = job.file;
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
  fail(`unknown mode ${JSON.stringify(job.mode)} — expected "serve" or "tunnel"`);
}

mkdirSync(job.dataDir, { recursive: true });
const logFile = join(job.dataDir, `${label}.log`);
const logFd = openSync(logFile, "a");

const scriptPath = fileURLToPath(new URL(`./${script}`, import.meta.url));
const child = spawn(process.execPath, [scriptPath], {
  detached: true, // own session: survives this launcher's exit, no setsid(1) needed
  env,
  stdio: ["ignore", logFd, logFd, "ipc"],
});
closeSync(logFd); // the child holds its own dup of the fd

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
      settle(resolvePromise, { port: msg.port, token: msg.token });
    }
  });
  child.on("error", (err) => settle(reject, new Error(`cannot spawn ${script}: ${err.message}`)));
  child.on("exit", (code) => settle(reject, new Error(`${script} exited before reporting ready (code ${code}) — see ${logFile}`)));
});

try {
  const { port, token } = await ready;
  if (job.preview !== true) writeFileSync(join(job.dataDir, `${label}.pid`), String(child.pid));
  // Contract: stdout carries exactly one JSON line, nothing else.
  console.log(JSON.stringify({ port, token }));
  // Release the child for good: drop IPC and our handle reference so this
  // process can exit while the daemon keeps running.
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
