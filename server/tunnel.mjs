#!/usr/bin/env node
// tern-bioviewer SSH tunnel daemon.
//
// Listens on 127.0.0.1:0 and forwards each accepted TCP connection to the
// BioViewer server on the remote host by piping the socket through
//
//   ssh -W 127.0.0.1:<port> <target>
//
// so ~/.ssh/config, ProxyJump and agents all apply. Environment:
//
//   BIOVIEWER_SSH_TARGET      ssh target (host, user@host, or a config alias)
//   BIOVIEWER_REMOTE_PORT     server port on the remote loopback
//   BIOVIEWER_TOKEN           /api token; used to verify the path before ready
//   BIOVIEWER_SSH_CONNECT_TIMEOUT  optional, defaults to 8 (seconds)
//
// Before reporting ready over IPC it performs an authenticated /api/ping
// through itself, proving ssh auth and the remote endpoint both work.

import { createServer } from "node:net";
import { spawn } from "node:child_process";
import { request } from "node:http";

const SSH_TARGET = process.env.BIOVIEWER_SSH_TARGET;
const REMOTE_PORT = Number(process.env.BIOVIEWER_REMOTE_PORT || 0);
const TOKEN = process.env.BIOVIEWER_TOKEN || "";
const CONNECT_TIMEOUT = process.env.BIOVIEWER_SSH_CONNECT_TIMEOUT || "8";

function fail(message) {
  console.error(`bioviewer-tunnel: ${message}`);
  process.exit(1);
}
// Accepts anything ssh does: config aliases, user@host, IPv6 literals —
// anything without whitespace, and no leading '-' so it can't smuggle an
// option past the literal `--` separator in sshArgs().
if (!SSH_TARGET || !/^[^\s-][^\x00-\x1f\s]*$/.test(SSH_TARGET)) {
  fail(`missing or invalid BIOVIEWER_SSH_TARGET ${JSON.stringify(SSH_TARGET)} — a host, user@host, or ~/.ssh/config alias`);
}
if (!Number.isInteger(REMOTE_PORT) || REMOTE_PORT <= 0 || REMOTE_PORT > 65535) {
  fail(`invalid BIOVIEWER_REMOTE_PORT ${JSON.stringify(process.env.BIOVIEWER_REMOTE_PORT)} — the remote server's TCP port`);
}
if (!TOKEN) fail("missing BIOVIEWER_TOKEN — the remote server reports it on startup");

/** Live ssh children and client sockets, torn down together. */
const children = new Set();
const sockets = new Set();

function die(message, code = 1) {
  console.error(`bioviewer-tunnel: ${message}`);
  shutdown(code);
}

function shutdown(code) {
  process.exitCode = code; // survives even if close()'s callback never runs
  for (const child of children) {
    try {
      child.kill("SIGTERM");
    } catch {}
  }
  for (const socket of sockets) socket.destroy();
  try {
    server.close(() => process.exit(code));
  } catch {}
  // Connections with in-flight ssh pipes can outlast server.close.
  setTimeout(() => process.exit(code), 2000).unref();
}
for (const sig of ["SIGINT", "SIGTERM"]) {
  process.on(sig, () => shutdown(0));
}

function sshArgs() {
  return [
    "-T", // no pty: raw stream forwarding
    "-o", "BatchMode=yes", // never prompt; auth failures fail fast
    "-o", `ConnectTimeout=${CONNECT_TIMEOUT}`,
    "-W", `127.0.0.1:${REMOTE_PORT}`,
    "--", SSH_TARGET,
  ];
}

const server = createServer((socket) => {
  sockets.add(socket);
  socket.on("close", () => sockets.delete(socket));

  const ssh = spawn("ssh", sshArgs(), { stdio: ["pipe", "pipe", "pipe"] });
  children.add(ssh);
  let stderr = "";
  ssh.stderr.on("data", (c) => {
    stderr += c;
    if (stderr.length > 8192) stderr = stderr.slice(-8192); // ring buffer
  });

  socket.pipe(ssh.stdin);
  ssh.stdout.pipe(socket);

  socket.on("error", () => {});
  socket.on("close", () => {
    // Client gone: end the ssh side too, don't leave ssh -W lingering.
    if (!ssh.killed) ssh.kill("SIGTERM");
  });
  ssh.on("error", (err) => {
    console.error(`bioviewer-tunnel: cannot run ssh: ${err.message} — is OpenSSH installed?`);
    socket.destroy();
  });
  ssh.on("exit", (code) => {
    children.delete(ssh);
    if (code !== null && code !== 0 && stderr.trim()) {
      console.error(`bioviewer-tunnel: ssh to ${SSH_TARGET} exited ${code}: ${stderr.trim()}`);
    }
    socket.destroy();
  });
});

server.on("error", (err) => {
  fail(`cannot bind 127.0.0.1: ${err.message}`);
});

/** One authenticated GET through the tunnel itself. */
function pingThroughTunnel(port) {
  return new Promise((resolvePromise, reject) => {
    const req = request(
      {
        host: "127.0.0.1",
        port,
        path: "/api/ping",
        method: "GET",
        headers: { "x-bioviewer-token": TOKEN },
        timeout: 30000,
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => {
          try {
            resolvePromise({ status: res.statusCode, json: JSON.parse(body) });
          } catch {
            resolvePromise({ status: res.statusCode, json: null });
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
    req.end();
  });
}

server.listen(0, "127.0.0.1", async () => {
  const { port } = server.address();
  console.log(`bioviewer-tunnel forwarding 127.0.0.1:${port} → ${SSH_TARGET} → 127.0.0.1:${REMOTE_PORT}`);
  try {
    const result = await pingThroughTunnel(port);
    if (result.status !== 200 || !result.json?.ok) {
      if (result.status === 403 || result.status === 401) {
        return die(
          `remote server rejected the token (HTTP ${result.status}) — restart the remote server or fix BIOVIEWER_TOKEN`,
        );
      }
      return die(
        `remote endpoint answered HTTP ${result.status} on /api/ping — is the BioViewer server running on ${SSH_TARGET}:${REMOTE_PORT}?`,
      );
    }
  } catch (err) {
    return die(
      `cannot reach the remote server through ssh (${err.message}) — check \`ssh ${SSH_TARGET}\` works non-interactively and the server is up on ${SSH_TARGET}:${REMOTE_PORT}`,
    );
  }
  // Only now is the path proven: IPC for the launcher, banner for the log.
  if (process.send) process.send({ ready: true, port, token: TOKEN });
});
