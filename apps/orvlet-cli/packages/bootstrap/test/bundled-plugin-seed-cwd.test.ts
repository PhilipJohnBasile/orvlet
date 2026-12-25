// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/bundled-plugin-seed-cwd.test.ts
// specs/standalone-desktop.md, "Agent and helper discovery": the official plugins are seeded (and their
// code later run) from directories beside the agent's entry file and its own code. The working
// directory is a candidate only in a development runtime, so a packaged agent running inside a hostile
// checkout cannot seed that checkout's packages/node-repl-host.
import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { officialPluginSeedBaseDirs } from "../src/app/bundled-plugin-seed-source.ts";

async function fromDecoyCheckout(body: (root: string) => void): Promise<void> {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-plugin-seed-decoy-")));
  const previousCwd = process.cwd();
  try {
    process.chdir(root);
    body(root);
  } finally {
    process.chdir(previousCwd);
    await rm(root, { recursive: true, force: true });
  }
}

test("a packaged agent does not resolve official plugins from its working directory", async () => {
  await fromDecoyCheckout((root) => {
    assert.ok(!officialPluginSeedBaseDirs({ ORVLET_RUNTIME_ENV: "production" }).includes(root));
    assert.ok(!officialPluginSeedBaseDirs({}).includes(root), "no marker is treated as packaged");
  });
});

test("a development agent keeps the working directory as the last candidate", async () => {
  await fromDecoyCheckout((root) => {
    const dirs = officialPluginSeedBaseDirs({ ORVLET_RUNTIME_ENV: "development" });
    assert.equal(dirs.at(-1), root);
  });
});

test("the entry file's directory stays first in every runtime", () => {
  const entryDir = process.argv[1] ? join(process.argv[1], "..") : undefined;
  for (const env of [{ ORVLET_RUNTIME_ENV: "production" }, { ORVLET_RUNTIME_ENV: "development" }]) {
    assert.equal(officialPluginSeedBaseDirs(env)[0], entryDir);
  }
});
