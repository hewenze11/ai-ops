// Build the console with the static preset and copy the result into the Python
// package, in one step.
//
// Two things this script exists to prevent:
//
//  1. Forgetting the copy. The service serves `ai_ops/console_web/`, so a build
//     that stays in `console/.output/` has no effect on what users see.
//  2. A silent preset fallback. `AI_OPS_CONSOLE_PRESET=static` switches nitro to
//     the static target; a typo falls back to the Cloudflare preset without
//     failing, which produces a `.output/public` that looks plausible but has no
//     `_shell.html`. We refuse to copy in that case.
//
// Usage: node scripts/release.mjs [--skip-build]

import { spawnSync } from "node:child_process";
import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const consoleDir = resolve(here, "..");
const repoDir = resolve(consoleDir, "..");
const outDir = join(consoleDir, ".output", "public");
const target = join(repoDir, "ai_ops", "console_web");
const skipBuild = process.argv.includes("--skip-build");

function fail(message) {
  console.error("release: " + message);
  process.exit(1);
}

if (!skipBuild) {
  console.log("release: building with AI_OPS_CONSOLE_PRESET=static");
  // Run vite's own entry with this node binary instead of `npx`: Node 18.20+
  // refuses to spawn a `.cmd` without a shell (EINVAL), which surfaces here as
  // `exit null` and looks like a build failure rather than a spawn failure.
  const vite = join(consoleDir, "node_modules", "vite", "bin", "vite.js");
  if (!existsSync(vite)) fail("no " + vite + "; run npm install in console/ first");
  const build = spawnSync(process.execPath, [vite, "build"], {
    cwd: consoleDir,
    stdio: "inherit",
    env: { ...process.env, AI_OPS_CONSOLE_PRESET: "static" },
  });
  if (build.error) fail("vite build could not start: " + build.error.message);
  if (build.status !== 0) fail("vite build failed (exit " + build.status + ")");
}

// --- verify the build really is the static SPA -------------------------------
const shell = join(outDir, "_shell.html");
if (!existsSync(shell)) {
  fail(
    "no .output/public/_shell.html. The build did not use the static preset " +
      "(a wrong preset name silently falls back to Cloudflare). Check AI_OPS_CONSOLE_PRESET.",
  );
}
const assetsDir = join(outDir, "assets");
if (!existsSync(assetsDir)) fail("no .output/public/assets");
const assets = readdirSync(assetsDir);
const entry = assets.filter((name) => /^index-.*\.js$/.test(name));
if (entry.length !== 1) fail("expected exactly one index-*.js in assets, found " + entry.length);
if (!assets.some((name) => /^styles-.*\.css$/.test(name))) fail("no styles-*.css in assets");

const html = readFileSync(shell, "utf8");
const referenced = [...html.matchAll(/assets\/([A-Za-z0-9._-]+)/g)].map((m) => m[1]);
const missing = referenced.filter((name) => !assets.includes(name));
if (missing.length) fail("_shell.html references missing assets: " + missing.join(", "));

// --- copy, replacing the previous bundle entirely ---------------------------
rmSync(join(target, "assets"), { recursive: true, force: true });
cpSync(assetsDir, join(target, "assets"), { recursive: true });
// The shell is served as index.html; the build's own name (_shell.html) must not
// appear in the package or the service would have two copies to keep in sync.
rmSync(join(target, "_shell.html"), { force: true });
cpSync(shell, join(target, "index.html"));
for (const name of ["favicon.ico", "robots.txt"]) {
  if (existsSync(join(outDir, name))) cpSync(join(outDir, name), join(target, name));
}

// --- report -----------------------------------------------------------------
const copied = readdirSync(join(target, "assets"));
console.log("release: copied " + copied.length + " assets to ai_ops/console_web/assets");
console.log("release: shell -> ai_ops/console_web/index.html (" + statSync(shell).size + " bytes)");
console.log("release: entry " + entry[0]);
console.log("release: commit both directories; bump nothing else");
