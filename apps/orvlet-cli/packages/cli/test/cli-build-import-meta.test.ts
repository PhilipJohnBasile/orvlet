import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const cliDirectory = resolve(import.meta.dirname, "..");

test("the shipped CJS CLI resolves import.meta during bundling", async () => {
  const { stderr } = await execFileAsync(process.execPath, ["scripts/build.mjs"], {
    cwd: cliDirectory,
  });
  assert.doesNotMatch(stderr, /\[empty-import-meta\]/);

  const bundle = await readFile(resolve(cliDirectory, "dist/orvlet.cjs"), "utf8");
  const emptyFallback = bundle.match(/\bimport_meta\d*\s*=\s*\{\s*\}/);
  assert.equal(emptyFallback?.[0], undefined);
});
