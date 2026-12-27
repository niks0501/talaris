// Downloads the pinned speech models for checks that use the real ones. No MSIX
// carries them. A copy that still matches its pin is kept.
//
//   node scripts/msix/fetch-models.mjs <dir>
import { createWriteStream, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { sha256 } from "./checks.mjs";

const dir = process.argv[2] && resolve(process.argv[2]);
if (!dir) throw new Error("Name the folder to keep the speech files in.");
const here = dirname(fileURLToPath(import.meta.url));
const { models } = JSON.parse(readFileSync(join(here, "..", "release-inputs.json"), "utf8"));
mkdirSync(dir, { recursive: true });

const matches = (path, model) => existsSync(path) && statSync(path).size === model.size && sha256(path) === model.sha256;

for (const model of models) {
  const path = join(dir, model.file);
  if (matches(path, model)) continue;
  console.log(`Downloading ${model.file}...`);
  const response = await fetch(model.url);
  if (!response.ok) throw new Error(`${model.url} answered ${response.status}.`);
  const partial = `${path}.partial`;
  await pipeline(Readable.fromWeb(response.body), createWriteStream(partial));
  if (!matches(partial, model)) {
    rmSync(partial);
    throw new Error(`${model.file} does not match its pinned size and SHA-256.`);
  }
  renameSync(partial, path);
}
