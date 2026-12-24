const esbuild = require("esbuild");
const fs = require("fs");
const path = require("path");
const { writeThirdPartyNotices } = require("./scripts/third-party-notices.cjs");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const DIST = path.join(__dirname, "viewer", "dist");
const ASSETS_DIR = path.join(DIST, "assets");

const MOLSTUDIO_CORE_WASM = [
  "molstudio-wasm-engine.wasm",
  "molstudio-metrics.wasm",
  "molstudio-trajectory.wasm",
  "molstudio-crystallography.wasm",
  "molstudio-daq.wasm",
];

const WORKER_ENTRIES = {
  "assets/molstudio-worker": path.join(__dirname, "node_modules/@molstudio/core/dist/compute/worker.js"),
  "assets/molstudio-metrics-worker": path.join(__dirname, "node_modules/@molstudio/core/dist/compute/metrics-worker.js"),
  "assets/molstudio-flashvesper-worker": path.join(__dirname, "node_modules/@molstudio/flashvesper/dist/flashvesper-worker.js"),
  "assets/molstudio-flashvesper-cpu-worker": path.join(__dirname, "node_modules/@molstudio/flashvesper/dist/flashvesper-cpu-worker.js"),
  "assets/molstudio-trajectory-worker": path.join(__dirname, "node_modules/@molstudio/core/dist/compute/trajectory-worker.js"),
  "assets/molstudio-crystallography-worker": path.join(__dirname, "node_modules/@molstudio/core/dist/compute/crystallography-worker.js"),
  "assets/molstudio-daq-cpu-worker": path.join(__dirname, "node_modules/@molstudio/core/dist/compute/daq-cpu-worker.js"),
};

function copyWasmAssets() {
  fs.mkdirSync(ASSETS_DIR, { recursive: true });
  const coreAssets = path.join(__dirname, "node_modules/@molstudio/core/dist/assets");
  for (const file of MOLSTUDIO_CORE_WASM) {
    fs.copyFileSync(path.join(coreAssets, file), path.join(ASSETS_DIR, file));
  }
  fs.copyFileSync(
    path.join(__dirname, "node_modules/@molstudio/flashvesper/dist/assets/molstudio-flashvesper.wasm"),
    path.join(ASSETS_DIR, "molstudio-flashvesper.wasm"),
  );
}

const viewerAssets = {
  name: "viewer-assets",
  setup(build) {
    build.onEnd(({ errors, metafile }) => {
      if (errors.length === 0) {
        fs.copyFileSync(path.join(__dirname, "viewer", "index.html"), path.join(DIST, "index.html"));
        copyWasmAssets();
        if (metafile) writeThirdPartyNotices(metafile, __dirname, DIST);
      }
    });
  },
};

async function main() {
  fs.rmSync(DIST, { recursive: true, force: true });
  const [appContext, workerContext] = await Promise.all([
    esbuild.context({
      entryPoints: {
        "assets/app": "viewer/src/main.tsx",
      },
      bundle: true,
      format: "iife",
      minify: production,
      metafile: production,
      sourcemap: !production,
      platform: "browser",
      target: ["es2024"],
      outdir: DIST,
      logLevel: "info",
      loader: { ".css": "css", ".woff": "file", ".woff2": "file", ".ttf": "file" },
      plugins: [viewerAssets],
      define: {
        "process.env.NODE_ENV": production ? '"production"' : '"development"',
      },
    }),
    esbuild.context({
      entryPoints: WORKER_ENTRIES,
      bundle: true,
      format: "esm",
      minify: production,
      sourcemap: !production,
      platform: "browser",
      target: ["es2024"],
      outdir: DIST,
      logLevel: "info",
    }),
  ]);

  if (watch) {
    await Promise.all([appContext.watch(), workerContext.watch()]);
    return;
  }
  await Promise.all([appContext.rebuild(), workerContext.rebuild()]);
  await Promise.all([appContext.dispose(), workerContext.dispose()]);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
