// specs/fixture-queue.md: a failed proof names the diagnostics it left in its output folder.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { listDiagnostics } from "../scripts/run-fixture-queue.mjs";

test("only failure diagnostics are named, sorted, with their sizes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "fixture-diagnostics-"));
  await writeFile(join(directory, "main-window-timeout-1.png"), "two");
  await writeFile(join(directory, "main-window-timeout-0.png"), "one");
  await writeFile(join(directory, "startup-failure.json"), "{}");
  await writeFile(join(directory, "failure.png"), "x");
  await writeFile(join(directory, "receipt.json"), "{}");
  await writeFile(join(directory, "main-window-timeout-not-a-number.png"), "x");
  await mkdir(join(directory, "main-window-timeout-2.png"));
  assert.deepEqual(await listDiagnostics(directory), [
    { name: "failure.png", bytes: 1 },
    { name: "main-window-timeout-0.png", bytes: 3 },
    { name: "main-window-timeout-1.png", bytes: 3 },
    { name: "startup-failure.json", bytes: 2 },
  ]);
});

test("a missing output folder is no diagnostics", async () => {
  assert.deepEqual(await listDiagnostics(join(tmpdir(), "does-not-exist-orvlet-fixture")), []);
});
