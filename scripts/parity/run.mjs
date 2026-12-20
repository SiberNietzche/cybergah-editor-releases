// Preview ↔ export parity for animations and mask transitions.
// Bundles parity-entry.ts (preview values + export strings), then runs every
// export string in FFmpeg (aevalsrc) and compares.
// Usage: node scripts/parity/run.mjs [path/to/ffmpeg]
import { build } from "rolldown";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const ff = process.argv[2] ?? join(here, "../../src-tauri/ffmpeg-bin/ffmpeg.exe");
const dir = mkdtempSync(join(tmpdir(), "parity-"));
const bundle = join(dir, "parity.mjs");
await build({ input: join(here, "parity-entry.ts"), output: { file: bundle, format: "esm" }, logLevel: "warn" });
const json = join(dir, "parity.json");
const log = console.log;
let data = "";
console.log = (s) => (data += s);
await import(pathToFileURL(bundle).href);
console.log = log;
writeFileSync(json, data);
const out = execFileSync("python", [join(here, "ffparity.py"), json, ff], { encoding: "utf8" });
process.stdout.write(out);
const worst = /worst: \[\(([\d.e+-]+)/.exec(out);
if (out.includes("ERR") || (worst && Number(worst[1]) > 1e-6)) process.exit(1);
