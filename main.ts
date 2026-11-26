// Skyline Runner — build entrypoint.
//
// The grader runs `node main.ts` from the repository root. This script
// assembles the complete, self-contained game into `out/` by copying the
// authored source files from `src/`. No network, no dependencies, no
// external assets: everything the game needs already lives in this repo.

import { cpSync, existsSync, mkdirSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(fileURLToPath(import.meta.url));
const srcDir = join(root, "src");
const outDir = join(root, "out");

const REQUIRED_FILES = ["index.html", "style.css", "game.js"];

function fail(message: string): never {
  console.error(`[build] ERROR: ${message}`);
  process.exit(1);
}

function main(): void {
  if (!existsSync(srcDir)) {
    fail(`source directory not found: ${srcDir}`);
  }
  for (const name of REQUIRED_FILES) {
    const p = join(srcDir, name);
    if (!existsSync(p)) fail(`missing source file: src/${name}`);
    const size = statSync(p).size;
    if (size === 0) fail(`source file is empty: src/${name}`);
    console.log(`[build] src/${name} (${size} bytes)`);
  }

  // Start from a clean output directory so stale files never leak in.
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  for (const name of REQUIRED_FILES) {
    cpSync(join(srcDir, name), join(outDir, name));
    console.log(`[build] wrote out/${name}`);
  }

  console.log("[build] done — open out/index.html to play Skyline Runner.");
}

main();
