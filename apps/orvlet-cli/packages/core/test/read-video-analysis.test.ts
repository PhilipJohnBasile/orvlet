import assert from "node:assert/strict";
import test from "node:test";
import { readVideoFile } from "../src/tool/handlers/read-video.ts";
import { formatReadModelContent } from "../src/tool/handlers/read-output.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

test("approved video reads keep large local media out of tool result memory", async () => {
  const context = { videoAnalysisAvailable: true, fileSystemPort: {
    stat: async () => ({ kind: "file", sizeBytes: 4 * 1024 ** 3 }),
    readBinaryFile: async () => { throw Error("Whole-video reads must not run."); },
  } } as unknown as ToolExecutionContext;
  const output = await readVideoFile("/tmp/full-movie.mp4", "video/mp4", context);
  assert.equal(output.base64, "");
  assert.equal(output.originalSize, 4 * 1024 ** 3);
  const blocks = formatReadModelContent(output);
  assert.ok(Array.isArray(blocks));
  assert.equal(blocks[0]?.type, "video");
  assert.equal(blocks[0]?.type === "video" && blocks[0].source?.path, "/tmp/full-movie.mp4");
  assert.equal(blocks[0]?.type === "video" && blocks[0].dataUrl, "");
});

test("hosts without full-video analysis retain bounded inline video reads", async () => {
  const context = { fileSystemPort: { readBinaryFile: async (request: { maxBytes: number }) => {
    assert.ok(request.maxBytes > 0);
    return { content: new Uint8Array([1, 2, 3]), bytesRead: 3, sizeBytes: 3 };
  } } } as unknown as ToolExecutionContext;
  const output = await readVideoFile("/tmp/clip.mp4", "video/mp4", context);
  assert.equal(output.filePath, undefined);
  assert.equal(output.base64, "AQID");
});

test("full-video references reject empty files and directories", async () => {
  for (const info of [{ kind: "file", sizeBytes: 0 }, { kind: "directory", sizeBytes: 4096 }]) {
    const context = { videoAnalysisAvailable: true, fileSystemPort: { stat: async () => info } } as unknown as ToolExecutionContext;
    await assert.rejects(readVideoFile("/tmp/video.mp4", "video/mp4", context), /nonempty regular video/);
  }
});
