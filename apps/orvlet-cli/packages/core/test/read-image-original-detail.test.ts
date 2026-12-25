// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/read-image-original-detail.test.ts
// Row 1877 (specs/view-image-original-detail.md): Read on an image with detail "original" returns the
// image without the usual downscale only for a model that declares original-detail support.
import assert from "node:assert/strict";
import test from "node:test";
import { READ_IMAGE_MAX_DIMENSION, READ_IMAGE_ORIGINAL_MAX_DIMENSION, ReadInputSchema } from "@orvlet/contracts";
import { formatReadModelContent } from "../src/tool/handlers/read-output.ts";
import { readImageFile } from "../src/tool/handlers/read-image.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";

function context(originalImageDetail: boolean | undefined) {
  const requests: Array<{ maxDimension: number; maxTokens?: number }> = [];
  const ctx = {
    model: { properties: originalImageDetail === undefined ? {} : { originalImageDetail } },
    fileSystemPort: { readBinaryFile: async () => ({ content: new Uint8Array([1, 2, 3]), bytesRead: 3, sizeBytes: 3 }) },
    imageProcessorPort: {
      prepareForModel: async (request: { maxDimension: number; maxTokens?: number }) => {
        requests.push(request);
        return { data: new Uint8Array([1, 2, 3]), mediaType: "image/png", transformedSizeBytes: 3, resized: false, compressed: false, strategy: "none", width: 4000, height: 3000, originalWidth: 4000, originalHeight: 3000 };
      },
    },
  } as unknown as ToolExecutionContext;
  return { ctx, requests };
}

test("the Read schema accepts a detail choice and rejects an unknown one", () => {
  assert.equal(ReadInputSchema.safeParse({ file_path: "/a/shot.png", detail: "original" }).success, true);
  assert.equal(ReadInputSchema.safeParse({ file_path: "/a/shot.png", detail: "huge" }).success, false);
});

test("a supporting model gets the original-detail image without the token cap", async () => {
  const { ctx, requests } = context(true);
  const output = await readImageFile("/a/shot.png", "image/png", ctx, { detail: "original" });
  assert.equal(requests[0]!.maxDimension, READ_IMAGE_ORIGINAL_MAX_DIMENSION);
  assert.equal(requests[0]!.maxTokens, undefined);
  assert.equal(output.detail, "original");
  assert.equal(output.detailNote, undefined);
});

test("a model without support gets the usual image and a note", async () => {
  for (const flag of [false, undefined]) {
    const { ctx, requests } = context(flag);
    const output = await readImageFile("/a/shot.png", "image/png", ctx, { detail: "original" });
    assert.equal(requests[0]!.maxDimension, READ_IMAGE_MAX_DIMENSION);
    assert.ok(requests[0]!.maxTokens);
    assert.equal(output.detail, undefined);
    assert.match(output.detailNote ?? "", /does not take original-detail images/);
    const blocks = formatReadModelContent(output);
    assert.ok(Array.isArray(blocks));
    assert.equal(blocks.at(-1)?.type, "text");
  }
});

test("a read without detail is unchanged", async () => {
  const { ctx, requests } = context(true);
  const output = await readImageFile("/a/shot.png", "image/png", ctx);
  assert.equal(requests[0]!.maxDimension, READ_IMAGE_MAX_DIMENSION);
  assert.equal(output.detail, undefined);
  assert.equal(output.detailNote, undefined);
});
