// Run with: pnpm exec tsx --test packages/server/test/remote-bundle-import-meta.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const serverDirectory = resolve(import.meta.dirname, "..");
const tsxLoaderUrl = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;

test("shipped remote server CJS bundle has zero empty import_meta fallbacks", async () => {
  const { stderr } = await execFileAsync(process.execPath, ["--import", tsxLoaderUrl, "build-remote.ts"], {
    cwd: serverDirectory,
  });
  assert.doesNotMatch(stderr, /\[empty-import-meta\]/);

  const bundle = await readFile(resolve(serverDirectory, "dist/remote/orvlet-server.cjs"), "utf8");
  const emptyFallback = bundle.match(/\bimport_meta\d*\s*=\s*\{\s*\}/);
  assert.equal(emptyFallback?.[0], undefined);

  const residualMember = bundle.match(/\bimport_meta\d*\./);
  assert.equal(residualMember?.[0], undefined);
});
