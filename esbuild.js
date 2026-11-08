const esbuild = require("esbuild");
const fs = require("fs");
const path = require("path");

const production = process.argv.includes("--production");
const watch = process.argv.includes("--watch");

const DIST = path.join(__dirname, "viewer", "dist");

/** The prebuilt Mol* Viewer app that the classic page loads as `window.molstar`. */
const copyPlugin = {
  name: "copy-plugin",
  setup(build) {
    build.onEnd(() => {
      const molstarSrc = path.join(__dirname, "node_modules", "molstar", "build", "viewer");
      const molstarDest = path.join(DIST, "assets", "molstar");
      fs.mkdirSync(molstarDest, { recursive: true });
      for (const [src, dest] of [
        ["molstar.js", "molstar.js"],
        ["theme/light.css", "light.css"],
        ["theme/dark.css", "dark.css"],
      ]) {
        fs.copyFileSync(path.join(molstarSrc, src), path.join(molstarDest, dest));
      }
      for (const page of ["index.html", "classic.html"]) {
        fs.copyFileSync(path.join(__dirname, "viewer", page), path.join(DIST, page));
      }
      console.log("Copied Mol* runtime and pages to viewer/dist/");
    });
  },
};

async function main() {
  const context = await esbuild.context({
    entryPoints: {
      "assets/app": "viewer/src/main.tsx",
      "assets/classic": "viewer/src/classic.ts",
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
