#!/usr/bin/env node
// Copy *.ks template files from src/scaffold/templates -> dist/scaffold/templates
// so the published package includes them. Pure Node, no extra deps.

import { promises as fs } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const src = path.join(root, "src", "scaffold", "templates");
const dst = path.join(root, "dist", "scaffold", "templates");

async function main() {
  let files;
  try {
    files = await fs.readdir(src);
  } catch (err) {
    if (err.code === "ENOENT") {
      console.warn(`[copy-templates] no templates source dir at ${src}; skipping`);
      return;
    }
    throw err;
  }
  await fs.mkdir(dst, { recursive: true });
  let n = 0;
  for (const f of files) {
    if (!f.endsWith(".ks")) continue;
    await fs.copyFile(path.join(src, f), path.join(dst, f));
    n += 1;
  }
  console.log(`[copy-templates] copied ${n} templates -> ${dst}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
