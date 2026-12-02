const esbuild = require("esbuild");
const fs = require("fs");
const path = require("path");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const DIST = path.join(__dirname, "viewer", "dist");

const copyPlugin = {
  name: "copy-html",
  setup(build) {
    build.onEnd(({ errors }) => {
      if (errors.length === 0) {
        fs.copyFileSync(path.join(__dirname, "viewer", "index.html"), path.join(DIST, "index.html"));
      }
    });
  },
};

async function main() {
  fs.rmSync(DIST, { recursive: true, force: true });
  const context = await esbuild.context({
    entryPoints: {
      "assets/app": "viewer/src/main.tsx",
    },
    bundle: true,
    format: "iife",
    minify: production,
    sourcemap: !production,
    platform: "browser",
    target: ["es2024"],
    outdir: DIST,
    logLevel: "info",
    loader: { ".css": "css", ".woff": "file", ".woff2": "file", ".ttf": "file" },
    plugins: [copyPlugin],
    define: {
      "process.env.NODE_ENV": production ? '"production"' : '"development"',
    },
  });

  if (watch) {
    await context.watch();
    return;
  }
  await context.rebuild();
  await context.dispose();
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
