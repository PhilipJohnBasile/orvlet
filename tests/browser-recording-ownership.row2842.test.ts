import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordBrowserVideo } from "../packages/desktop/src/main/browserView/browserVideoRecorder.ts";

test("outer recording preserves an existing destination before factory ownership and on publication failure", async t => {
  const root = await mkdtemp(join(tmpdir(), "recording-owner-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const existing = join(root, "existing.webm"); await writeFile(existing, "user-owned bytes");
  const run = (signal: AbortSignal, factory: Parameters<typeof recordBrowserVideo>[0]["createRecorder"]) => recordBrowserVideo({
    tempRoot: root, recordingId: "existing", targetFrame: {}, viewport: { width: 160, height: 90 }, fps: 15, signal,
    executeScenario: async () => {}, createRecorder: factory,
  });
  const aborted = new AbortController(); aborted.abort();
  await assert.rejects(run(aborted.signal, async () => { throw new Error("must not construct"); }), /cancelled/u);
  assert.equal(await readFile(existing, "utf8"), "user-owned bytes");
  await assert.rejects(run(new AbortController().signal, async () => { throw new Error("construction failure"); }), /construction failure/u);
  assert.equal(await readFile(existing, "utf8"), "user-owned bytes");
  await assert.rejects(run(new AbortController().signal, async input => {
    await writeFile(input.outputPath, "owned recording bytes", { flag: "wx" });
    return { stop: async () => {}, cancel: async () => {} };
  }), /EEXIST/u);
  assert.equal(await readFile(existing, "utf8"), "user-owned bytes");
  assert.deepEqual(await readdir(root), ["existing.webm"], "private operation directories are cleaned");
});
