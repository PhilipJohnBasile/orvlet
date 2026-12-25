// specs/dynamic-workflows.md, "Workflow child in the standalone binary": the hidden child command loads the
// generated entry ESM through createRequire inside a SEA binary (where the main script's import() resolves
// only built-ins) and through import() elsewhere; both yield the same start().
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { renderChildEntry } from "@orvlet/dynamic-workflow-runtime";
import { loadDwfChildEntry } from "../src/dwf-child-command.ts";

async function entryFile(t: test.TestContext, source: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-dwf-child-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "dwfeval-test.mjs");
  await writeFile(path, source);
  return path;
}

test("the rendered workflow entry loads the same way through createRequire (SEA) and import()", async (t) => {
  const payload = { marker: "sea-entry", maxOldSpaceSizeMb: 0 };
  const path = await entryFile(t, renderChildEntry(payload as never, { runId: "dwfeval-test" }));
  const viaRequire = await loadDwfChildEntry(path, { sea: true });
  const viaImport = await loadDwfChildEntry(path, { sea: false });
  for (const entry of [viaRequire, viaImport]) {
    assert.equal(typeof entry.start, "function");
    assert.equal((entry as { payload?: { marker?: string } }).payload?.marker, "sea-entry");
  }
});

test("the SEA load path runs start() with the injected stdio", async (t) => {
  const path = await entryFile(
    t,
    'import vm from "node:vm";\nexport const start = async (deps) => { deps.stdout.write(String(vm.runInContext("1 + 1", deps.vm.createContext({})))); };\n',
  );
  const entry = await loadDwfChildEntry(path, { sea: true });
  let written = "";
  const { createContext, runInContext } = await import("node:vm");
  await entry.start?.({
    vm: { createContext, runInContext },
    createInterface: (await import("node:readline")).createInterface,
    stdin: process.stdin,
    stdout: { write: (chunk: string) => (written += chunk) },
  });
  assert.equal(written, "2");
});

test("outside a SEA binary the default path keeps import()", async (t) => {
  // A top-level await entry only loads through import(); require(esm) refuses it.
  const path = await entryFile(t, "await Promise.resolve();\nexport const start = async () => {};\n");
  assert.equal(typeof (await loadDwfChildEntry(path)).start, "function");
  await assert.rejects(loadDwfChildEntry(path, { sea: true }), /top-level await|ERR_REQUIRE_ASYNC_MODULE/i);
});
