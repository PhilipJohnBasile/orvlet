// Row 3152: a local image's persisted metadata must describe the prepared bytes the FilePart
// actually serves, while the source block and original* fields keep the pick's provenance.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { resolveTurnAttachments } from "../src/runtime/helpers/attachments.ts";
import { persistUserPrompt } from "../src/runtime/methods/message-persistence.ts";

const ORIGINAL = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const PREPARED = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 5, 6, 7, 8, 9]);
const ORIGINAL_HASH = createHash("sha256").update(ORIGINAL).digest("hex");
const PREPARED_HASH = createHash("sha256").update(PREPARED).digest("hex");

function options() {
  return {
    fileSystemPort: {
      stat: async () => ({ kind: "file", sizeBytes: ORIGINAL.byteLength, mtimeMs: 1 }),
      readTextFile: async () => ({
        content: ORIGINAL.toString("base64"),
        sizeBytes: ORIGINAL.byteLength,
        revision: { hash: `sha256:${ORIGINAL_HASH}` },
      }),
    },
    imageProcessorPort: {
      prepareForModel: async () => ({
        data: PREPARED,
        mediaType: "image/jpeg",
        width: 4,
        height: 2,
        originalWidth: 8,
        originalHeight: 4,
        resized: true,
        transformedSizeBytes: PREPARED.byteLength,
      }),
    },
    artifactStore: {
      writeToolResultArtifact: async (request: { content: string }) => ({
        id: "prepared-image",
        uri: "orvlet-artifact://task/prepared-image",
        bytes: request.content.length,
        contentType: "text/plain",
        createdAt: new Date(),
      }),
    },
    sessionId: "task",
    traceContext: { traceId: "trace" },
    workingDirectory: "/work",
  } as never;
}

test("row3152 local image: served metadata uses prepared bytes and keeps original provenance", async () => {
  const [resolved] = await resolveTurnAttachments(
    [{ type: "image", path: "photo.png", filename: "photo.png", mimeType: "image/png" }] as never,
    options(),
  );
  assert.ok(resolved);
  assert.equal(resolved.mime, "image/jpeg");
  assert.equal(resolved.metadata.sizeBytes, PREPARED.byteLength, "metadata size is the served image");
  assert.equal(resolved.metadata.sha256, PREPARED_HASH, "metadata digest is the served image");
  assert.equal(resolved.metadata.image?.resized, true);
  // The source block remains the original attachment for provenance and file-path follow-ups.
  const block = resolved.contentBlock as {
    type: "image";
    source?: { kind: string; sizeBytes?: number; sha256?: string; path?: string };
  };
  assert.equal(block.type, "image");
  assert.equal(block.source?.kind, "local_file");
  assert.equal(block.source?.sizeBytes, ORIGINAL.byteLength);
  assert.equal(block.source?.sha256, `sha256:${ORIGINAL_HASH}`);
  assert.equal(block.source?.path, "/work/photo.png");
  // The persisted URL and metadata URI name the prepared artifact, never the source path.
  assert.equal(resolved.url, "orvlet-artifact://task/prepared-image");
  assert.equal(resolved.metadata.artifactUri, "orvlet-artifact://task/prepared-image");
  assert.equal(resolved.metadata.originalUrl, "photo.png", "original source reference stays explicit provenance");
});

test("row3152 local image: ordinary persisted FilePart retains both byte identities", async () => {
  const resolved = await resolveTurnAttachments(
    [{ type: "image", path: "photo.png", filename: "photo.png", mimeType: "image/png" }] as never,
    options(),
  );
  const parts: Array<Record<string, any>> = [];
  await persistUserPrompt.call({
    sessionId: "task", sessionStore: {}, config: {}, getTools: () => [],
    getSessionModelSelection: () => ({ providerId: "provider", modelId: "model" }),
    persistMessage: async () => {},
    persistPart: async (part: unknown) => { parts.push(JSON.parse(JSON.stringify(part))); },
  } as never, "message-1" as never, "Read this image", resolved, { traceId: "trace" } as never);
  const part = parts.find((item) => item.type === "file");
  assert.ok(part);
  assert.equal(part.metadata.sizeBytes, PREPARED.byteLength);
  assert.equal(part.metadata.sha256, PREPARED_HASH);
  assert.equal(part.metadata.originalSizeBytes, ORIGINAL.byteLength);
  assert.equal(part.metadata.originalSha256, ORIGINAL_HASH);
  assert.equal(part.source.path, "/work/photo.png");
  assert.equal(part.metadata.originalUrl, "photo.png");
});
