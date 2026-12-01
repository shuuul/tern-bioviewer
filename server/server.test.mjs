// Tests for server/launch.mjs + server/serve.mjs (and tunnel failure paths).
// Exercises the real launcher, real daemons, real HTTP calls — no mocks.
//
//   node --test server/*.test.mjs

import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const HERE = dirname(fileURLToPath(import.meta.url));
const LAUNCH = join(HERE, "launch.mjs");
const TUNNEL = join(HERE, "tunnel.mjs");
const dataDir = mkdtempSync(join(tmpdir(), "bioviewer-test-"));
const saveDir = join(dataDir, "exports");
mkdirSync(saveDir, { recursive: true });

// Route the daemon's save exports at a throwaway dir.
process.env.BIOVIEWER_SAVE_DIR = saveDir;

function launch(job, timeout = 30000) {
  return spawnSync(process.execPath, [LAUNCH], {
    input: JSON.stringify(job),
    encoding: "utf8",
    timeout,
  });
}

function call({ port, token, path, method = "GET", body, headers = {} }) {
  return new Promise((resolvePromise, reject) => {
    const h = { ...headers };
    if (token) h["x-bioviewer-token"] = token;
    const req = request({ host: "127.0.0.1", port, path, method, headers: h, timeout: 35000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () =>
        resolvePromise({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }),
      );
    });
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function killPidFile(name) {
  const file = join(dataDir, name);
  if (!existsSync(file)) return;
  const pid = Number(readFileSync(file, "utf8").trim());
  // The launcher spawns the daemon detached, so the pid is a process group:
  // signal the group to reach any ssh children too. Fall back to the pid.
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {}
  }
}

let endpoint; // {port, token}
let serverPid;

// ---------------------------------------------------------------- launch --

test("serve mode: launcher exits 0, prints {port,token} as the only stdout line", () => {
  const r = launch({ mode: "serve", dataDir });
  assert.equal(r.error, undefined);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.signal, null);
  const lines = r.stdout.trim().split("\n");
  assert.equal(lines.length, 1, `stdout must be exactly one JSON line, got: ${r.stdout}`);
  const out = JSON.parse(lines[0]);
  assert.ok(Number.isInteger(out.port) && out.port > 0);
  assert.match(out.token, /^[0-9a-f]+$/);
  endpoint = out;
  serverPid = Number(readFileSync(join(dataDir, "server.pid"), "utf8").trim());
  assert.ok(serverPid > 0);
});

test("the daemon survives the launcher's exit", async () => {
  assert.ok(endpoint, "previous test must populate endpoint");
  await delay(300); // launcher is long gone; daemon must still answer
  const r = await call({ port: endpoint.port, token: endpoint.token, path: "/api/ping" });
  assert.equal(r.status, 200);
  assert.deepEqual(JSON.parse(r.body.toString()), { ok: true, version: 1 });
  process.kill(serverPid, 0); // still alive, still our daemon
});

// ----------------------------------------------------------- stdin edges --

test("launcher rejects malformed and incomplete input", () => {
  for (const [name, input] of [
    ["non-JSON", "not json{{{"],
    ["empty", ""],
    ["unknown mode", JSON.stringify({ mode: "frobnicate", dataDir })],
    ["serve without dataDir", JSON.stringify({ mode: "serve" })],
    ["tunnel without target", JSON.stringify({ mode: "tunnel", port: 9, token: "x", dataDir })],
    ["tunnel without token", JSON.stringify({ mode: "tunnel", target: "localhost", port: 9, dataDir })],
    ["tunnel with bad port", JSON.stringify({ mode: "tunnel", target: "localhost", port: -1, token: "x", dataDir })],
  ]) {
    const r = spawnSync(process.execPath, [LAUNCH], { input, encoding: "utf8", timeout: 10000 });
    assert.notEqual(r.status, 0, `${name} should fail`);
    assert.match(r.stderr, /bioviewer-launch:/, `${name} should explain itself on stderr`);
    assert.equal(r.stdout.trim(), "", `${name} must not print JSON on failure`);
  }
});

// ------------------------------------------------------------------ auth --

test("token gates /api/* and /file; pages stay open", async () => {
  const noTok = await call({ port: endpoint.port, path: "/api/ping" });
  assert.equal(noTok.status, 403);
  const badTok = await call({ port: endpoint.port, token: "wrong", path: "/api/state" });
  assert.equal(badTok.status, 403);
  // Query-param token also authenticates (the pane's page URL uses it).
  const qTok = await call({ port: endpoint.port, path: `/api/ping?token=${endpoint.token}` });
  assert.equal(qTok.status, 200);
  // The viewer page itself needs no token (it can't know it before load).
  const page = await call({ port: endpoint.port, path: "/" });
  assert.notEqual(page.status, 403);
});

test("server.log never contains the token", () => {
  const log = readFileSync(join(dataDir, "server.log"), "utf8");
  assert.match(log, /listening on 127\.0\.0\.1/);
  assert.ok(!log.includes(endpoint.token), "token must not leak into server.log");
});

// --------------------------------------------------------------- /file ----

test("/file streams local bytes with name/gzip headers and proper failures", async () => {
  const f = join(dataDir, "test.pdb");
  writeFileSync(f, "ATOM      1  N   ALA A   1\n");
  const ok = await call({ port: endpoint.port, token: endpoint.token, path: `/file?path=${encodeURIComponent(f)}` });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.toString(), "ATOM      1  N   ALA A   1\n");
  assert.equal(ok.headers["x-file-name"], "test.pdb");
  assert.equal(ok.headers["x-file-gzipped"], "0");

  const missing = await call({ port: endpoint.port, token: endpoint.token, path: "/file" });
  assert.equal(missing.status, 400);
  const absent = await call({
    port: endpoint.port,
    token: endpoint.token,
    path: `/file?path=${encodeURIComponent(join(dataDir, "nope.pdb"))}`,
  });
  assert.equal(absent.status, 404);
  const unauth = await call({ port: endpoint.port, path: `/file?path=${encodeURIComponent(f)}` });
  assert.equal(unauth.status, 403);
});

test("/assets cannot serve files outside viewer/dist", async () => {
  // WhatWG URL normalization resolves plain and %-encoded dot segments
  // before the route sees them, so also try double-encoded dots and
  // encoded-slash traversal that survive normalization. Status may be
  // 403 (guard) or 404 (normalized away) — what matters is no bytes leak.
  const secret = join(HERE, "..", "viewer", ".traversal-secret.txt");
  writeFileSync(secret, "TRAVERSAL-SECRET-MARKER");
  try {
    for (const path of [
      "/assets/%252e%252e/.traversal-secret.txt",
      "/assets/..%2f.traversal-secret.txt",
      "/assets/%2e%2e/.traversal-secret.txt",
    ]) {
      const r = await call({ port: endpoint.port, path });
      assert.notEqual(r.status, 200, `${path} must not be served`);
      assert.ok(!r.body.includes("TRAVERSAL-SECRET-MARKER"), `${path} leaked bytes`);
    }
  } finally {
    rmSync(secret, { force: true });
  }
});

// -------------------------------------------------------- command queue ---

test("/api/load enqueues; long-poll /api/cmd delivers to a waiting viewer", async () => {
  const load = { command: "loadFile", path: "/tmp/x.pdb", loadCommand: "loadStructure", label: "x" };
  // Start the long-poll first so it exercises the waiter path, not the queue.
  const pending = call({ port: endpoint.port, token: endpoint.token, path: "/api/cmd?after=999999" });
  await delay(50);
  const posted = await call({
    port: endpoint.port,
    token: endpoint.token,
    path: "/api/load",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(load),
  });
  assert.equal(posted.status, 200);
  const got = await pending;
  assert.equal(got.status, 200);
  const { cmd } = JSON.parse(got.body.toString());
  assert.equal(cmd.command, "load");
  assert.equal(cmd.load.command, "loadStructure"); // loadCommand remapped
  assert.equal(cmd.load.path, "/tmp/x.pdb");
  assert.match(cmd.load.requestId, /^srv-/); // synthesized for the block
  assert.ok(cmd.seq > 0);
});

test("viewer events update /api/state", async () => {
  const ev = { command: "ready", page: "studio" };
  const posted = await call({
    port: endpoint.port,
    token: endpoint.token,
    path: "/api/event",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(ev),
  });
  assert.equal(posted.status, 200);
  const st = await call({ port: endpoint.port, token: endpoint.token, path: "/api/state" });
  const state = JSON.parse(st.body.toString());
  assert.equal(state.ready, true);
  assert.equal(state.page, "studio");
  assert.ok(state.events.some((e) => /viewer ready/.test(e.text)));
});
test("objects event replaces /api/state objects (and clears on empty)", async () => {
  const objects = [
    { id: "mol1", label: "x.pdb", kind: "structure" },
    { id: "vol1", label: "emd_1832.map", kind: "volume" },
  ];
  const posted = await call({
    port: endpoint.port,
    token: endpoint.token,
    path: "/api/event",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ command: "objects", objects }),
  });
  assert.equal(posted.status, 200);
  const st = await call({ port: endpoint.port, token: endpoint.token, path: "/api/state" });
  assert.deepEqual(JSON.parse(st.body.toString()).objects, objects);

  // Viewer unloaded everything → state reflects it (replacement, not append).
  await call({
    port: endpoint.port,
    token: endpoint.token,
    path: "/api/event",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ command: "objects", objects: [] }),
  });
  const st2 = await call({ port: endpoint.port, token: endpoint.token, path: "/api/state" });
  assert.deepEqual(JSON.parse(st2.body.toString()).objects, []);
});

test("/api/save writes bytes under the save dir with a sanitized name", async () => {
  const posted = await call({
    port: endpoint.port,
    token: endpoint.token,
    path: "/api/save",
    method: "POST",
    headers: { "x-file-name": "../evil shot.png" },
    body: Buffer.from([0x89, 0x50, 0x4e, 0x47]),
  });
  assert.equal(posted.status, 200);
  const { path: out } = JSON.parse(posted.body.toString());
  // Contained in saveDir and a bare filename — "/" in the name was
  // sanitized, so no escaping the exports dir.
  assert.equal(dirname(out), saveDir, `saved inside saveDir, got ${out}`);
  assert.equal(readFileSync(out).toString("hex"), "89504e47");
});

// ---------------------------------------------------------------- tunnel --

test("tunnel to an unreachable target fails nonzero with an actionable error", () => {
  const r = spawnSync(process.execPath, [LAUNCH], {
    input: JSON.stringify({
      mode: "tunnel",
      target: "127.0.0.1",
      port: 65000,
      token: "deadbeef".repeat(4),
      dataDir,
    }),
    encoding: "utf8",
    timeout: 40000,
    env: { ...process.env, BIOVIEWER_SSH_CONNECT_TIMEOUT: "3" },
  });
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout.trim(), "");
  assert.match(r.stderr, /bioviewer-launch:.*(ready|exited|ssh|cannot)/s);
});

test("tunnel daemon refuses bad env (direct run, leading-dash target)", () => {
  // "-oFoo" must never reach ssh as an option: the validator rejects a
  // leading '-' before sshArgs' `--` separator would matter.
  const r = spawnSync(process.execPath, [TUNNEL], {
    encoding: "utf8",
    timeout: 10000,
    env: { ...process.env, BIOVIEWER_SSH_TARGET: "-oProxyCommand=x", BIOVIEWER_REMOTE_PORT: "65000", BIOVIEWER_TOKEN: "x" },
  });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /BIOVIEWER_SSH_TARGET/);
});

// -------------------------------------------------------------- cleanup ---

after(() => {
  killPidFile("server.pid");
  killPidFile("tunnel.pid");
  rmSync(dataDir, { recursive: true, force: true });
});
