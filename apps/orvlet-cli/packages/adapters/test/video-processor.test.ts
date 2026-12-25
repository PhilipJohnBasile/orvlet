import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExecutionPort, ExecutionResult } from "@orvlet/contracts";
import { createNativeVideoProcessor } from "../src/video/index.ts";
const trace = { traceId: "test", spanId: "test" };

test("native adapter validates timeline output and removes private media after every outcome", async () => {
  const root = await mkdtemp(join(tmpdir(), "video-adapter-test-"));
  try {
    for (const mode of ["success", "wrong-end", "invalid-json", "failure", "cancelled"]) {
      const controller = new AbortController();
      const port: ExecutionPort = { run: async (request) => {
        assert.equal(request.command.mode, "argv");
        if (request.command.mode !== "argv") throw Error("unexpected shell");
        const args = request.command.args!;
        assert.equal(request.command.file, "/trusted/engine");
        assert.equal(args[0], "video-read");
        await writeFile(join(args.at(-1)!, "clip.mp4"), new Uint8Array([1, 2, 3]));
        if (mode === "cancelled") controller.abort();
        return { status: "completed", exitCode: mode === "failure" ? 1 : 0,
          stdout: { text: mode === "invalid-json" ? "garbage" : JSON.stringify({ startSeconds: 30, endSeconds: mode === "wrong-end" ? 60 : 40 }) },
          stderr: { text: "" } } as ExecutionResult;
      } } as ExecutionPort;
      const decoder = createNativeVideoProcessor({ executionPort: port, executablePath: "/trusted/engine", tempRoot: root });
      const work = decoder.readSection({ filePath: "/tmp/movie with spaces.mp4", revision: "r", startSeconds: 30, durationSeconds: 10, audioSeconds: 0, trace }, { signal: controller.signal });
      if (mode === "success") assert.equal((await work).video.byteLength, 3);
      else await assert.rejects(work);
      assert.deepEqual(await readdir(root), [], `${mode} cleaned temporary output`);
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("unsafe decoder locations and unbounded ranges fail before process execution", async () => {
  const port = { run: async () => { throw Error("must not execute"); } } as unknown as ExecutionPort;
  assert.throws(() => createNativeVideoProcessor({ executionPort: port, executablePath: "engine" }));
  const decoder = createNativeVideoProcessor({ executionPort: port, executablePath: "/trusted/engine" });
  for (const durationSeconds of [0, -2, 11, Infinity]) await assert.rejects(decoder.readSection({ filePath: "/tmp/a.mp4", revision: "r", startSeconds: 0, durationSeconds, audioSeconds: 0, trace }), /bounds/);
  await assert.rejects(decoder.inspect({ filePath: "https://example.com/video.mp4", trace }), /local absolute/);
});
