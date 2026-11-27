// Skyline Runner — build entrypoint for the make.fun grader.
//
// The grader mounts this repository read-only and runs:
//   node /bot/main.ts
// with MAKEFUN_BOT_DIR pointing at the mounted repo and
// MAKEFUN_OUTPUT_DIR pointing at a writable, empty output directory.
// This script therefore never writes inside the repo: it assembles the
// playable game (plain HTML/CSS/JS from src/) into the output directory.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Resolve the bot (repo) directory: the grader-provided environment
// variable wins; otherwise fall back to the directory containing this
// file, so a plain local `node main.ts` run also works.
const selfDir: string = dirname(fileURLToPath(import.meta.url));
const botDir: string = process.env.MAKEFUN_BOT_DIR ?? selfDir;

// Resolve the output directory the same way: the grader-provided
// writable directory wins; otherwise fall back to <repo>/out.
const outDir: string =
  process.env.MAKEFUN_OUTPUT_DIR ?? join(botDir, "out");

// The game is exactly these three static files. The list is fixed so
// the build log and the produced output are fully deterministic.
const files: string[] = ["index.html", "style.css", "game.js"];

function main(): void {
  const srcDir: string = join(botDir, "src");

  // Read every source up front. A missing or unreadable file throws
  // here, before anything is written, and the process exits non-zero.
  const payloads: Map<string, Buffer> = new Map();
  for (const name of files) {
    const data: Buffer = readFileSync(join(srcDir, name));
    payloads.set(name, data);
    console.log(`[build] src/${name} (${data.byteLength} bytes)`);
  }

  // The output directory is writable in the grader (and the local
  // <repo>/out fallback is writable in a normal checkout).
  mkdirSync(outDir, { recursive: true });

  // Write each buffered payload verbatim, so the bytes on disk are
  // exactly the bytes whose sizes were logged above — byte-identical
  // output for identical input, with no second read of the sources.
  for (const name of files) {
    const data: Buffer | undefined = payloads.get(name);
    if (data === undefined) {
      throw new Error(`missing buffered payload for ${name}`);
    }
    writeFileSync(join(outDir, name), data);
    console.log(`[build] wrote ${name}`);
  }

  console.log("[build] done");
}

main();
