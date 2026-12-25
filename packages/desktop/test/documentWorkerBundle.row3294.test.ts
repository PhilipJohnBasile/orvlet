// specs/document-text-extraction.md. Exercise the real bundled ZIP reader outside the checkout.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { build } from "tsup";
import { documentWorkerBuild } from "../scripts/document-worker-build.js";

test("the packaged document worker can load its ZIP reader without the repo or a global require", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-worker-bundle-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entry = resolve(import.meta.dirname, "..", documentWorkerBuild.entry.documentExtractionWorker);
  await build({
    ...documentWorkerBuild,
    entry: { documentExtractionWorker: entry },
    config: false,
    outDir: dir,
    minify: true,
    silent: true,
  });
  const worker = join(dir, "documentExtractionWorker.js");
  await writeFile(join(dir, "package.json"), '{"type":"module"}');
  const input = join(dir, "sample.rtf");
  const output = join(dir, "result.txt");
  await writeFile(input, String.raw`{\rtf1 visible}`);
  await promisify(execFile)(process.execPath, ["--max-old-space-size=192", worker, input, ".rtf", output], {
    cwd: dir,
    env: { ELECTRON_RUN_AS_NODE: "1", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
    timeout: 15_000,
    maxBuffer: 4096,
  });
  assert.equal((await readFile(output, "utf8")).trim(), "visible");
});
