import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { request } from "node:http";
import { brotliDecompressSync, gunzipSync, gzipSync } from "node:zlib";

const HERE = dirname(fileURLToPath(import.meta.url));
const LAUNCH = join(HERE, "launch.mjs");
const SERVE = join(HERE, "serve.mjs");
const TUNNEL = join(HERE, "tunnel.mjs");
const dataDir = mkdtempSync(join(tmpdir(), "bioviewer-test-"));
const saveDir = join(dataDir, "exports");
const smallFile = join(dataDir, "small test.pdb");
const smallBytes = Buffer.from("ATOM      1  N   ALA A   1\n");
writeFileSync(smallFile, smallBytes);

function launch(job, env = process.env) {
  return spawnSync(process.execPath, [LAUNCH], {
    input: JSON.stringify(job),
    encoding: "utf8",
    env,
    timeout: 30000,
  });
}

function call({ port, token, path, method = "GET", body, headers = {} }) {
  return new Promise((resolve, reject) => {
    const requestHeaders = { ...headers, ...(token ? { "x-bioviewer-token": token } : {}) };
    const req = request({ host: "127.0.0.1", port, path, method, headers: requestHeaders, timeout: 5000 }, async (res) => {
      try {
        const chunks = [];
        for await (const chunk of res) chunks.push(chunk);
        resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) });
      } catch (error) {
        reject(error);
      }
    });
    req.on("timeout", () => req.destroy(new Error("request timed out")));
    req.on("error", reject);
    req.end(body);
  });
}

async function startPreview(t, file, idleMs = 0) {
  const child = spawn(process.execPath, [SERVE], {
    env: { ...process.env, BIOVIEWER_FILE: file, BIOVIEWER_PREVIEW_IDLE_MS: String(idleMs) },
    stdio: ["ignore", "ignore", "inherit", "ipc"],
  });
  const exited = once(child, "exit");
  t.after(() => child.kill());
  const address = await Promise.race([
    once(child, "message").then(([message]) => message),
    exited.then(([code]) => { throw new Error(`Preview exited before readiness (${code})`); }),
  ]);
  return { address, exited };
}

let endpoint;

test("launcher prints one endpoint and the server survives its exit", async () => {
  const r = launch({ mode: "serve", dataDir, file: smallFile }, { ...process.env, BIOVIEWER_SAVE_DIR: saveDir });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim().split("\n").length, 1);
  endpoint = JSON.parse(r.stdout);
  assert.ok(Number.isInteger(endpoint.port) && endpoint.port > 0);
  assert.match(endpoint.token, /^[0-9a-f]+$/);
  const result = await call({ ...endpoint, path: "/api/ping" });
  assert.deepEqual(JSON.parse(result.body), { ok: true, version: 1 });
  assert.ok(!readFileSync(join(dataDir, "server.log"), "utf8").includes(endpoint.token));
});

test("launcher rejects invalid serve and tunnel configurations", () => {
  for (const job of [
    null,
    { mode: "unknown" },
    { mode: "serve", file: smallFile },
    { mode: "serve", dataDir },
    { mode: "serve", dataDir, file: "relative.pdb" },
    { mode: "tunnel", port: 9, token: "x", dataDir },
    { mode: "tunnel", target: "localhost", port: 9, dataDir },
    { mode: "tunnel", target: "localhost", port: -1, token: "x", dataDir },
  ]) {
    const r = launch(job);
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /bioviewer-launch:/);
    assert.equal(r.stdout.trim(), "");
  }
});

test("token gates file and state, and the file is fixed at launch", async () => {
  for (const path of ["/file", "/api/state"]) {
    const unauthorized = await call({ port: endpoint.port, path });
    assert.equal(unauthorized.status, 403);
  }
  const path = `/file?token=${endpoint.token}&gzip=1&path=${encodeURIComponent(join(dataDir, "server.log"))}`;
  const result = await call({ port: endpoint.port, path });
  assert.equal(result.status, 200);
  assert.equal(result.headers["x-file-gzipped"], "0");
  assert.equal(result.headers["x-file-format"], "pdb");
  assert.equal(decodeURIComponent(result.headers["x-file-label"]), "small test");
  assert.deepEqual(result.body, smallBytes);
});

test("asset requests stay within viewer/dist/assets", async () => {
  for (const path of ["/assets/..%2f..%2findex.html", "/assets/..%2findex.html"]) {
    const result = await call({ port: endpoint.port, path });
    assert.equal(result.status, 403);
  }
});

test("larger files stream as gzip on request, and uppercase .GZ streams unchanged", async (t) => {
  const bytes = Buffer.alloc(32 * 1024, 0x42);
  const rawFile = join(dataDir, "large + sample.mrc");
  const gzFile = `${rawFile}.GZ`;
  const existingGzip = gzipSync(bytes, { level: 9 });
  writeFileSync(rawFile, bytes);
  writeFileSync(gzFile, existingGzip);
  const [rawPreview, gzPreview] = await Promise.all([startPreview(t, rawFile), startPreview(t, gzFile)]);

  const raw = await call({ ...rawPreview.address, path: "/file" });
  assert.equal(raw.headers["x-file-gzipped"], "0");
  assert.deepEqual(raw.body, bytes);

  const zipped = await call({ ...rawPreview.address, path: "/file?gzip=1" });
  assert.equal(zipped.status, 200);
  assert.equal(zipped.headers["x-file-gzipped"], "1");
  assert.equal(zipped.headers["x-file-format"], "ccp4");
  assert.equal(decodeURIComponent(zipped.headers["x-file-label"]), "large + sample");
  assert.equal(zipped.headers["content-encoding"], undefined);
  assert.equal(zipped.headers["content-length"], undefined);
  assert.ok(zipped.body.byteLength < bytes.byteLength);
  assert.deepEqual(gunzipSync(zipped.body), bytes);

  const existing = await call({ ...gzPreview.address, path: "/file?gzip=1" });
  assert.equal(existing.status, 200);
  assert.equal(existing.headers["x-file-gzipped"], "1");
  assert.equal(Number(existing.headers["content-length"]), existingGzip.byteLength);
  assert.deepEqual(existing.body, existingGzip);
});

test("viewer assets negotiate brotli/gzip compression and support HEAD", async () => {
  const rawRes = await call({ port: endpoint.port, path: "/assets/app.css" });
  assert.equal(rawRes.status, 200);
  assert.equal(rawRes.headers["content-encoding"], undefined);
  assert.equal(rawRes.headers["cache-control"], "public, max-age=3600");

  const gzRes = await call({
    port: endpoint.port,
    path: "/assets/app.css",
    headers: { "accept-encoding": "gzip, deflate" },
  });
  assert.equal(gzRes.status, 200);
  assert.equal(gzRes.headers["content-encoding"], "gzip");
  assert.equal(gzRes.headers["vary"], "accept-encoding");
  assert.ok(gzRes.body.length < rawRes.body.length);
  assert.deepEqual(gunzipSync(gzRes.body), rawRes.body);

  const brRes = await call({
    port: endpoint.port,
    path: "/assets/app.css",
    headers: { "accept-encoding": "gzip, deflate, br" },
  });
  assert.equal(brRes.status, 200);
  assert.equal(brRes.headers["content-encoding"], "br");
  assert.equal(brRes.headers["vary"], "accept-encoding");
  assert.ok(brRes.body.length < gzRes.body.length);
  assert.deepEqual(brotliDecompressSync(brRes.body), rawRes.body);

  const headRes = await call({ port: endpoint.port, path: "/assets/app.css", method: "HEAD" });
  assert.equal(headRes.status, 200);
  assert.equal(headRes.body.length, 0);

  const immutableRes = await call({
    port: endpoint.port,
    path: "/assets/app.css?v=abc123",
    headers: { "accept-encoding": "br" },
  });
  assert.equal(immutableRes.status, 200);
  assert.equal(immutableRes.headers["cache-control"], "public, max-age=31536000, immutable");
  assert.equal(immutableRes.headers["content-encoding"], "br");
  assert.deepEqual(brotliDecompressSync(immutableRes.body), rawRes.body);
});

test("workspace mode reuses one server and delivers files over long-poll per viewer", async (t) => {
  const wsDir = join(dataDir, "workspace-test");
  const env = { ...process.env, BIOVIEWER_PORT: "0", BIOVIEWER_SAVE_DIR: saveDir };
  const first = launch({ mode: "workspace", dataDir: wsDir }, env);
  assert.equal(first.status, 0, first.stderr);
  const ep1 = JSON.parse(first.stdout);
  t.after(async () => {
    await call({ ...ep1, path: "/api/shutdown", method: "POST" }).catch(() => {});
  });

  // Second launch reuses the exact same server port and token.
  const second = launch({ mode: "workspace", dataDir: wsDir }, env);
  assert.equal(second.status, 0, second.stderr);
  assert.deepEqual(JSON.parse(second.stdout), ep1);

  // Queue first file before viewer connects; /next drains it immediately.
  const open1 = await call({
    ...ep1,
    path: "/api/viewers/v1/open",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file: smallFile }),
  });
  assert.equal(open1.status, 200);
  const open1Body = JSON.parse(open1.body);
  assert.equal(open1Body.ok, true);
  assert.equal(open1Body.active, false);

  const next1 = await call({ ...ep1, path: "/api/viewers/v1/next" });
  assert.equal(next1.status, 200);
  const files1 = JSON.parse(next1.body).files;
  assert.equal(files1.length, 1);
  assert.equal(files1[0].label, "small test");

  const fetched = await call({ ...ep1, path: `/file/${files1[0].id}?gzip=1` });
  assert.equal(fetched.status, 200);
  assert.deepEqual(fetched.body, smallBytes);

  // Start a parked long-poll, then push a second file and confirm active=true & immediate delivery.
  const waiting = call({ ...ep1, path: "/api/viewers/v1/next" });
  await new Promise((r) => setTimeout(r, 80));
  const open2 = await call({
    ...ep1,
    path: "/api/viewers/v1/open",
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ file: smallFile }),
  });
  assert.equal(open2.status, 200);
  assert.equal(JSON.parse(open2.body).active, true);
  const next2 = await waiting;
  assert.equal(next2.status, 200);
  assert.equal(JSON.parse(next2.body).files.length, 1);
});

test("missing and non-regular source files fail with HTTP errors", async (t) => {
  const missingFile = join(dataDir, "missing.cif");
  const directory = join(dataDir, "directory.cif");
  mkdirSync(directory);
  const [missing, invalid] = await Promise.all([startPreview(t, missingFile), startPreview(t, directory)]);
  assert.equal((await call({ ...missing.address, path: "/file" })).status, 404);
  assert.equal((await call({ ...invalid.address, path: "/file" })).status, 400);
});

test("preview state is isolated, and the process expires when the block stops polling", async (t) => {
  const anotherFile = join(dataDir, "another.pdb");
  writeFileSync(anotherFile, "second");
  const [one, two] = await Promise.all([startPreview(t, smallFile, 1000), startPreview(t, anotherFile, 1000)]);
  assert.notEqual(one.address.token, two.address.token);

  const publish = await call({
    ...one.address, path: "/api/state", method: "POST",
    body: JSON.stringify({ loaded: true, error: null }),
  });
  assert.equal(publish.status, 200);
  const [firstState, secondState] = await Promise.all([
    call({ ...one.address, path: "/api/state" }),
    call({ ...two.address, path: "/api/state" }),
  ]);
  assert.deepEqual(JSON.parse(firstState.body), { loaded: true, error: null });
  assert.deepEqual(JSON.parse(secondState.body), { loaded: false, error: null });
  assert.deepEqual((await call({ ...one.address, path: "/file" })).body, smallBytes);
  assert.equal((await call({ ...two.address, path: "/file" })).body.toString(), "second");
  assert.deepEqual(await one.exited, [0, null]);
  assert.deepEqual(await two.exited, [0, null]);
});

test("authenticated shutdown stops a running preview, and delayed shutdown cancels on reload", async (t) => {
  const { address, exited } = await startPreview(t, smallFile);
  const denied = await call({ port: address.port, path: "/api/shutdown", method: "POST" });
  assert.equal(denied.status, 403);
  const accepted = await call({ ...address, path: "/api/shutdown", method: "POST" });
  assert.equal(accepted.status, 200);
  assert.deepEqual(JSON.parse(accepted.body), { ok: true });
  assert.deepEqual(await exited, [0, null]);

  const delayed = await startPreview(t, smallFile);
  const scheduled = await call({ ...delayed.address, path: "/api/shutdown?delay=250", method: "POST" });
  assert.equal(scheduled.status, 200);
  // A reload/ping cancels the delayed shutdown so Cmd+R keeps the preview alive.
  await new Promise((resolve) => setTimeout(resolve, 100));
  const ping = await call({ ...delayed.address, path: "/api/ping" });
  assert.equal(ping.status, 200);
  await new Promise((resolve) => setTimeout(resolve, 250));
  const stillAlive = await call({ ...delayed.address, path: "/api/ping" });
  assert.equal(stillAlive.status, 200);
  // Scheduling again without a subsequent ping exits after the delay.
  const finalShutdown = await call({ ...delayed.address, path: "/api/shutdown?delay=150", method: "POST" });
  assert.equal(finalShutdown.status, 200);
  assert.deepEqual(await delayed.exited, [0, null]);
});

test("exports write sanitized names under the save directory", async () => {
  const sent = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  const result = await call({
    ...endpoint, path: "/api/save", method: "POST", body: sent,
    headers: { "x-file-name": "../image.png" },
  });
  assert.equal(result.status, 200);
  const { path } = JSON.parse(result.body);
  assert.equal(dirname(path), saveDir);
  assert.deepEqual(readFileSync(path), sent);
});

test("tunnel reports an unreachable target and rejects a leading-dash target", () => {
  const result = launch(
    { mode: "tunnel", target: "127.0.0.1", port: 65000, token: "unused", dataDir },
    { ...process.env, BIOVIEWER_SSH_CONNECT_TIMEOUT: "3" },
  );
  assert.notEqual(result.status, 0);
  assert.equal(result.stdout.trim(), "");
  assert.match(result.stderr, /bioviewer-launch:.*(ready|exited|ssh|cannot)/s);

  const invalid = spawnSync(process.execPath, [TUNNEL], {
    encoding: "utf8",
    timeout: 10000,
    env: { ...process.env, BIOVIEWER_SSH_TARGET: "-oProxyCommand=x", BIOVIEWER_REMOTE_PORT: "65000", BIOVIEWER_TOKEN: "x" },
  });
  assert.equal(invalid.status, 1);
  assert.match(invalid.stderr, /BIOVIEWER_SSH_TARGET/);
});

test("serves extended formats (mtz, sf.cif, bcif, pse) and WASM assets with proper MIME", async (t) => {
  for (const [name, expectedFormat, expectedLabel] of [
    ["reflections.mtz", "mtz", "reflections"],
    ["1cbs.sf.cif.gz", "sfcif", "1cbs"],
    ["model.bcif", "bcif", "model"],
    ["workspace.pse", "pse", "workspace"],
  ]) {
    const file = join(dataDir, name);
    writeFileSync(file, name.endsWith(".gz") ? gzipSync(Buffer.from("data_test\n")) : Buffer.from("TEST"));
    const { address } = await startPreview(t, file);
    const res = await call({ ...address, path: "/file?gzip=1" });
    assert.equal(res.status, 200);
    assert.equal(res.headers["x-file-format"], expectedFormat);
    assert.equal(decodeURIComponent(res.headers["x-file-label"]), expectedLabel);
  }
  const wasmRes = await call({ port: endpoint.port, path: "/assets/molstudio-metrics.wasm" });
  assert.equal(wasmRes.status, 200);
  assert.equal(wasmRes.headers["content-type"], "application/wasm");
  assert.ok(wasmRes.body.length > 100000);
});

after(() => {
  for (const name of ["server.pid", "tunnel.pid"]) {
    const file = join(dataDir, name);
    if (!existsSync(file)) continue;
    try {
      process.kill(-Number(readFileSync(file)), "SIGTERM");
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  rmSync(dataDir, { recursive: true, force: true });
});
