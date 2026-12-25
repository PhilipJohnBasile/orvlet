import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { importArtifact, readManifest, sweepUnregisteredArtifacts, type ArtifactImportChecks } from "../src/coreml-artifact/artifactImport.js";

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "orvlet-artifact-"));
  const source = join(root, "src");
  await mkdir(source);
  await writeFile(join(source, "model.mlmodelc"), "bytes");
  const registry = join(root, "registry");
  await mkdir(registry);
  return { root, source, registry };
}
const good: ArtifactImportChecks = { compile: async (p) => p, parity: async () => true, placement: async () => true };

test("a passing import registers with one manifest and replaces the previous folder", async () => {
  const { root, source, registry } = await setup();
  const first = await importArtifact({ registry, name: "enc", source, checks: good });
  assert.ok(first.ok);
  const second = await importArtifact({ registry, name: "enc", source, checks: good });
  assert.ok(second.ok && first.ok && second.dir !== first.dir);
  const manifest = await readManifest(registry);
  assert.equal(manifest.artifacts.enc!.dir, second.ok ? second.dir : "");
  assert.deepEqual((await readdir(join(registry, "artifacts"))).length, 1);
  await rm(root, { recursive: true });
});

test("a failed parity gate or placement probe leaves the previous artifact registered and no leftovers", async () => {
  const { root, source, registry } = await setup();
  const first = await importArtifact({ registry, name: "enc", source, checks: good });
  assert.ok(first.ok);
  for (const checks of [{ ...good, parity: async () => false }, { ...good, placement: async () => false }, { ...good, compile: async () => { throw new Error("compile boom"); } }]) {
    const result = await importArtifact({ registry, name: "enc", source, checks });
    assert.equal(result.ok, false);
    assert.equal((await readManifest(registry)).artifacts.enc!.dir, first.ok ? first.dir : "");
    assert.equal((await readdir(join(registry, "artifacts"))).length, 1);
  }
  await rm(root, { recursive: true });
});

test("an invalid name is refused before anything is written", async () => {
  const { root, source, registry } = await setup();
  const result = await importArtifact({ registry, name: "../x", source, checks: good });
  assert.equal(result.ok, false);
  assert.deepEqual(await readdir(registry), []);
  await rm(root, { recursive: true });
});

test("a process killed after the checks passed leaves the previous artifact registered and the sweep clears the rest", async () => {
  const { root, source, registry } = await setup();
  const first = await importArtifact({ registry, name: "enc", source, checks: good });
  assert.ok(first.ok);
  const script = join(root, "kill.mjs");
  const module = fileURLToPath(new URL("../src/coreml-artifact/artifactImport.ts", import.meta.url));
  await writeFile(script, `import { importArtifact } from ${JSON.stringify(module)};
const ok = { compile: async (p) => p, parity: async () => true, placement: async () => true };
await importArtifact({ registry: ${JSON.stringify(registry)}, name: "enc", source: ${JSON.stringify(source)}, checks: ok, beforePublish: async () => { process.kill(process.pid, "SIGKILL"); await new Promise(() => {}); } });
`);
  const code = await new Promise<number | null>((resolve) => {
    const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), script], { stdio: "ignore" });
    child.on("exit", (exit, signal) => resolve(signal ? -1 : exit));
  });
  assert.equal(code, -1, "the child was killed by a signal");
  assert.equal((await readManifest(registry)).artifacts.enc!.dir, first.ok ? first.dir : "");
  assert.equal((await readdir(join(registry, "artifacts"))).length, 2, "the killed import left an unregistered folder");
  const removed = await sweepUnregisteredArtifacts(registry);
  assert.equal(removed.length, 1);
  assert.equal((await readdir(join(registry, "artifacts"))).length, 1);
  assert.equal(JSON.parse(await readFile(join(registry, "manifest.json"), "utf8")).artifacts.enc.dir, first.ok ? first.dir : "");
  await rm(root, { recursive: true });
});
