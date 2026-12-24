#!/usr/bin/env node
/**
 * End-to-end verification in a live Tern window checking:
 * 1. Selective URL-bar hiding (.kit-web-bar hidden for BioViewer, visible for normal Browser Blocks)
 * 2. Outer Tern gesture isolation (pinch / ctrl+wheel / swipe over BioViewer never change Tern font_size or navigate)
 * 3. Multi-finger & pointer gesture passthrough into MolStudio's 3D canvas:
 *    - Two-finger vertical scroll (wheel dy) -> camera distance changes
 *    - Two-finger horizontal scroll (wheel dx) -> camera responds, no back/forward navigation
 *    - Trackpad pinch (ctrl+wheel) -> bridged into Mol* zoom, no page zoom
 *    - WebKit gesturestart/gesturechange -> bridged into Mol* zoom
 *    - Pointer drag -> camera orbits
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TERN_APP =
  process.env.BIOVIEWER_TERN_APP || "/Applications/Tern.app/Contents/MacOS/tern";
const TERN_CLI = process.env.BIOVIEWER_TERN || "tern";
const STRICT_PINCH =
  process.argv.includes("--strict-pinch") || process.env.BIOVIEWER_STRICT_PINCH === "1";
const SETTINGS_PATH =
  process.platform === "darwin"
    ? path.join(os.homedir(), "Library/Application Support/Tern/settings.json")
    : path.join(os.homedir(), ".config/tern/settings.json");

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "tern-bv-gestures-"));
const SOCK = path.join(TMP_DIR, "control.sock");
const PDB_PATH = path.join(TMP_DIR, "bv-gesture-check.pdb");
fs.writeFileSync(
  PDB_PATH,
  [
    "ATOM      1  N   ALA A   1       0.000   0.000   0.000  1.00 20.00           N",
    "ATOM      2  CA  ALA A   1       1.458   0.000   0.000  1.00 20.00           C",
    "ATOM      3  C   ALA A   1       2.009   1.420   0.000  1.00 20.00           C",
    "ATOM      4  O   ALA A   1       1.251   2.390   0.000  1.00 20.00           O",
    "END",
    "",
  ].join("\n"),
);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readFontSize() {
  if (!fs.existsSync(SETTINGS_PATH)) return undefined;
  return JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8")).font_size;
}

function ctl(...args) {
  const res = spawnSync(TERN_CLI, ["ctl", "--control", SOCK, ...args], {
    encoding: "utf8",
  });
  if (res.status !== 0) {
    throw new Error(
      `tern ctl ${args.join(" ")} failed (${res.status}): ${res.stderr || res.stdout}`,
    );
  }
  return JSON.parse(res.stdout);
}

const WEB_PAGE_SEL = ".tn-pane.on .kit-web-page";

function webEval(fnSource) {
  const res = ctl(
    "webcall",
    WEB_PAGE_SEL,
    JSON.stringify({ op: "eval", function: fnSource }),
  );
  assert.equal(res.ok, true, `webcall eval failed: ${JSON.stringify(res)}`);
  return res.value;
}

function webInput(events) {
  const res = ctl(
    "webcall",
    WEB_PAGE_SEL,
    JSON.stringify({ op: "input", events }),
  );
  assert.equal(res.ok, true, `webcall input failed: ${JSON.stringify(res)}`);
  return res;
}

function cameraDistance(cam) {
  assert.ok(cam && Array.isArray(cam.position) && Array.isArray(cam.target), "camera snapshot missing");
  const dx = cam.position[0] - cam.target[0];
  const dy = cam.position[1] - cam.target[1];
  const dz = cam.position[2] - cam.target[2];
  return Math.hypot(dx, dy, dz);
}

function vecDist(a, b) {
  return Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
}

function getBioViewerWebview() {
  const stats = ctl("stats");
  const ws = (stats.webviews || []).filter((w) =>
    String(w.element || "").includes("kit-web-page"),
  );
  return ws.find((w) => w.title === "bv-gesture-check") ?? ws[ws.length - 1] ?? null;
}

async function getCamera() {
  return webEval("() => window.__bioviewer?.getCamera() ?? null");
}

const initialFontSize = readFontSize();
const ternProc = spawn(TERN_APP, ["--control", SOCK], {
  stdio: "ignore",
});

try {
  // Wait for control socket
  for (let i = 0; i < 60; i++) {
    if (fs.existsSync(SOCK)) break;
    await sleep(200);
  }
  assert.ok(fs.existsSync(SOCK), "Tern control socket did not appear");
  await sleep(1800);

  ctl("window-focus", "on");
  await sleep(300);
  ctl("click", ".tv-input");
  await sleep(200);
  ctl("type", `"tern open ${PDB_PATH}"`);
  ctl("key", "Enter");

  // Wait for BioViewer page to load the test structure
  let loadedTitle = "";
  let lastWebviews = [];
  for (let i = 0; i < 40; i++) {
    await sleep(300);
    const stats = ctl("stats");
    const ws = (stats.webviews || []).filter((w) =>
      String(w.element || "").includes("kit-web-page"),
    );
    lastWebviews = ws;
    if (ws.length > 0 && ws[ws.length - 1].title === "bv-gesture-check") {
      loadedTitle = ws[ws.length - 1].title;
      break;
    }
  }
  assert.equal(
    loadedTitle,
    "bv-gesture-check",
    `BioViewer did not finish loading test PDB (webviews=${JSON.stringify(lastWebviews)})`,
  );
  await sleep(500);

  // 1. Check .kit-web-bar is hidden on BioViewer tab
  const barBio = ctl("tree", ".kit-web-bar");
  assert.equal(barBio.count, 0, "Expected .kit-web-bar to be hidden on BioViewer tab");
  const pageTree = ctl("tree", WEB_PAGE_SEL);
  assert.equal(pageTree.count, 1, "Expected one active .kit-web-page");
  const [px, py, pw, ph] = pageTree.nodes[0].rect;
  const hostCx = Math.round(px + pw * 0.5);
  const hostCy = Math.round(py + ph * 0.4);
  console.log("PASS 1: .kit-web-bar hidden on BioViewer tab");

  // 2. Outer Tern gesture isolation (ctrl+wheel / swipe / pinch must not change Tern font_size or navigate;
  //    also explicitly inspect WKWebView pageZoom and whether outer pinch reaches WebView JS)
  const urlBefore = webEval("() => location.href");
  webEval(`() => {
    window.__bvPinchEvents = 0;
    const bump = (e) => {
      if (e.type.startsWith("gesture") || e.ctrlKey) window.__bvPinchEvents++;
    };
    for (const ev of ["wheel", "gesturestart", "gesturechange", "gestureend"]) {
      window.addEventListener(ev, bump, { capture: true, passive: true });
    }
    return true;
  }`);

  const wvBeforeOuter = getBioViewerWebview();
  const pageZoomBefore = wvBeforeOuter?.pageZoom ?? 1;

  ctl("move", String(hostCx), String(hostCy));
  ctl("wheel", "0", "-60", "ctrl");
  ctl("swipe", "left", String(hostCx), String(hostCy));
  await sleep(250);
  const pageZoomAfterWheelSwipe = getBioViewerWebview()?.pageZoom ?? 1;
  assert.ok(
    Math.abs(pageZoomAfterWheelSwipe - pageZoomBefore) < 0.01,
    `Outer ctrl+wheel/swipe mutated WebView pageZoom (${pageZoomBefore} -> ${pageZoomAfterWheelSwipe})`,
  );

  ctl("pinch", String(hostCx), String(hostCy), "1.5", "steps", "6");
  await sleep(300);
  const fontAfterOuter = readFontSize();
  assert.equal(
    fontAfterOuter,
    initialFontSize,
    `Outer pinch/wheel mutated Tern font_size (${initialFontSize} -> ${fontAfterOuter})`,
  );
  assert.equal(
    webEval("() => location.href"),
    urlBefore,
    "Outer gesture navigated BioViewer away from its URL",
  );
  const pageZoomAfterPinch = getBioViewerWebview()?.pageZoom ?? 1;
  const pinchEventsReachedJs = webEval("() => window.__bvPinchEvents ?? 0");
  const pinchInterceptedByTern =
    Math.abs(pageZoomAfterPinch - pageZoomBefore) > 0.01 && pinchEventsReachedJs === 0;
  if (pinchInterceptedByTern) {
    const msg =
      `Tern Browser Block intercepted outer pinch into WKWebView pageZoom ` +
      `(${pageZoomBefore.toFixed(2)} -> ${pageZoomAfterPinch.toFixed(2)}) with 0 events reaching WebView JS`;
    if (STRICT_PINCH) {
      assert.fail(msg);
    }
    console.warn(`WARN 2b (known Tern Browser Block limitation): ${msg}`);
    // Restore pageZoom to 1.0 so subsequent canvas hit-testing is unaffected.
    ctl("pinch", String(hostCx), String(hostCy), String((pageZoomBefore / pageZoomAfterPinch).toFixed(3)), "steps", "4");
    await sleep(200);
  }
  console.log(
    `PASS 2: Outer Tern UI isolated (font_size unchanged, no navigation, pageZoom=${pageZoomBefore.toFixed(2)}->${pageZoomAfterPinch.toFixed(2)}, jsPinchEvents=${pinchEventsReachedJs})`,
  );

  // Locate an uncovered point on <canvas> (compact panels can overlay the lower half)
  const canvasBox = webEval(`() => {
    const c = document.querySelector("canvas");
    if (!c) return null;
    const r = c.getBoundingClientRect();
    for (const fy of [0.25, 0.3, 0.35, 0.2, 0.4, 0.5]) {
      for (const fx of [0.5, 0.4, 0.6, 0.3, 0.7]) {
        const x = Math.round(r.left + r.width * fx);
        const y = Math.round(r.top + r.height * fy);
        if (document.elementFromPoint(x, y) === c) {
          return { cx: x, cy: y, w: r.width, h: r.height };
        }
      }
    }
    return {
      cx: Math.round(r.left + r.width / 2),
      cy: Math.round(r.top + r.height / 2),
      w: r.width,
      h: r.height,
      hit: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.className ?? null,
    };
  }`);
  assert.ok(
    canvasBox && canvasBox.w > 100 && canvasBox.h > 100 && !canvasBox.hit,
    `Could not find uncovered canvas point: ${JSON.stringify(canvasBox)}`,
  );

  // Wait until MolStudio camera is initialized
  let cam0 = null;
  for (let i = 0; i < 20; i++) {
    cam0 = await getCamera();
    if (cam0) break;
    await sleep(150);
  }
  assert.ok(cam0, "MolStudio camera not ready");

  // 3. Two-finger vertical scroll -> Mol* zoom
  const distBeforeV = cameraDistance(cam0);
  webInput([
    { type: "wheel", x: canvasBox.cx, y: canvasBox.cy, dx: 0, dy: -160 },
    { type: "wheel", x: canvasBox.cx, y: canvasBox.cy, dx: 0, dy: -160 },
  ]);
  await sleep(350);
  const camAfterV = await getCamera();
  const distAfterV = cameraDistance(camAfterV);
  assert.ok(
    Math.abs(distAfterV - distBeforeV) > 0.05,
    `Vertical two-finger scroll did not move camera (${distBeforeV.toFixed(3)} -> ${distAfterV.toFixed(3)})`,
  );
  console.log(
    `PASS 3: Two-finger vertical scroll reached MolStudio canvas (camera dist ${distBeforeV.toFixed(2)} -> ${distAfterV.toFixed(2)})`,
  );

  // 4. Two-finger horizontal scroll -> Mol* zoom, no browser back/forward navigation
  const distBeforeH = distAfterV;
  webInput([
    { type: "wheel", x: canvasBox.cx, y: canvasBox.cy, dx: 180, dy: 0 },
    { type: "wheel", x: canvasBox.cx, y: canvasBox.cy, dx: 180, dy: 0 },
  ]);
  await sleep(350);
  const camAfterH = await getCamera();
  const distAfterH = cameraDistance(camAfterH);
  assert.equal(webEval("() => location.href"), urlBefore, "Horizontal scroll triggered navigation");
  assert.ok(
    Math.abs(distAfterH - distBeforeH) > 0.05,
    `Horizontal two-finger scroll did not move camera (${distBeforeH.toFixed(3)} -> ${distAfterH.toFixed(3)})`,
  );
  console.log(
    `PASS 4: Two-finger horizontal scroll reached MolStudio canvas without navigation (${distBeforeH.toFixed(2)} -> ${distAfterH.toFixed(2)})`,
  );

  // 5. Trackpad pinch (ctrl+wheel) -> bridged into Mol* 3D zoom, HTML page scale stays 1
  const distBeforeCtrl = distAfterH;
  webInput([
    { type: "wheel", x: canvasBox.cx, y: canvasBox.cy, dx: 0, dy: -80, mods: ["ctrl"] },
    { type: "wheel", x: canvasBox.cx, y: canvasBox.cy, dx: 0, dy: -80, mods: ["ctrl"] },
  ]);
  await sleep(350);
  const camAfterCtrl = await getCamera();
  const distAfterCtrl = cameraDistance(camAfterCtrl);
  const pageScale = webEval("() => window.visualViewport?.scale ?? 1");
  assert.equal(pageScale, 1, `ctrl+wheel zoomed HTML page (scale=${pageScale})`);
  assert.ok(
    Math.abs(distAfterCtrl - distBeforeCtrl) > 0.05,
    `Pinch (ctrl+wheel) did not zoom MolStudio camera (${distBeforeCtrl.toFixed(3)} -> ${distAfterCtrl.toFixed(3)})`,
  );
  console.log(
    `PASS 5: Trackpad pinch (ctrl+wheel) bridged to MolStudio 3D zoom (${distBeforeCtrl.toFixed(2)} -> ${distAfterCtrl.toFixed(2)}, pageScale=${pageScale})`,
  );

  // 6. WebKit gesturestart/gesturechange -> bridged into Mol* 3D zoom
  const distBeforeGesture = distAfterCtrl;
  await sleep(120); // past 80ms ctrl+wheel dedupe window
  webEval(`() => {
    const c = document.querySelector("canvas");
    const cx = ${canvasBox.cx};
    const cy = ${canvasBox.cy};
    const make = (type, scale) => {
      const ev = new Event(type, { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "scale", { value: scale });
      Object.defineProperty(ev, "rotation", { value: 0 });
      Object.defineProperty(ev, "clientX", { value: cx });
      Object.defineProperty(ev, "clientY", { value: cy });
      return ev;
    };
    c.dispatchEvent(make("gesturestart", 1.0));
    c.dispatchEvent(make("gesturechange", 1.35));
    c.dispatchEvent(make("gesturechange", 1.7));
    c.dispatchEvent(make("gestureend", 1.7));
    return true;
  }`);
  await sleep(350);
  const camAfterGesture = await getCamera();
  const distAfterGesture = cameraDistance(camAfterGesture);
  assert.ok(
    Math.abs(distAfterGesture - distBeforeGesture) > 0.05,
    `WebKit gesturechange did not zoom MolStudio camera (${distBeforeGesture.toFixed(3)} -> ${distAfterGesture.toFixed(3)})`,
  );
  console.log(
    `PASS 6: WebKit gesturestart/gesturechange bridged to MolStudio 3D zoom (${distBeforeGesture.toFixed(2)} -> ${distAfterGesture.toFixed(2)})`,
  );

  // 7. Pointer drag rotate -> camera position orbits
  const posBeforeDrag = camAfterGesture.position;
  webInput([
    { type: "mouse", action: "down", x: canvasBox.cx, y: canvasBox.cy, button: "left" },
    { type: "mouse", action: "move", x: canvasBox.cx + 50, y: canvasBox.cy + 20 },
    { type: "mouse", action: "move", x: canvasBox.cx + 100, y: canvasBox.cy + 40 },
    { type: "mouse", action: "up", x: canvasBox.cx + 100, y: canvasBox.cy + 40, button: "left" },
  ]);
  await sleep(350);
  const camAfterDrag = await getCamera();
  const moved = vecDist(posBeforeDrag, camAfterDrag.position);
  assert.ok(moved > 0.1, `Pointer drag did not rotate MolStudio camera (delta=${moved.toFixed(4)})`);
  console.log(`PASS 7: Pointer drag orbited MolStudio camera (delta=${moved.toFixed(2)})`);

  // 8. Regular Browser Block in another Tern tab still shows .kit-web-bar
  ctl("key", "Cmd+t");
  await sleep(600);
  ctl("key", "Cmd+Shift+b");
  await sleep(800);
  const barRegular = ctl("tree", ".kit-web-bar");
  assert.equal(barRegular.count, 1, "Expected .kit-web-bar to be visible in regular Browser Block tab");
  ctl("key", "Cmd+1");
  await sleep(500);
  const barBioAgain = ctl("tree", ".kit-web-bar");
  assert.equal(barBioAgain.count, 0, "Expected .kit-web-bar to hide again when returning to BioViewer tab");
  console.log("PASS 8: Regular Browser Block tab retains .kit-web-bar; BioViewer tab hides it again");

  console.log("\nALL 8 TERN GESTURE & CHROME CHECKS PASSED!");
} finally {
  try {
    ctl("close");
  } catch {
    // ignore
  }
  ternProc.kill("SIGTERM");
  await sleep(300);
  try {
    ternProc.kill("SIGKILL");
  } catch {
    // ignore
  }
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
  // Ensure settings.json font_size was not mutated
  if (initialFontSize !== undefined && readFontSize() !== initialFontSize) {
    const settings = JSON.parse(fs.readFileSync(SETTINGS_PATH, "utf8"));
    settings.font_size = initialFontSize;
    fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2));
  }
}
