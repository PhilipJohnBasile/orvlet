import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { PROTOCOL_V4_LIMITS } from "@orvlet/shared/orvlet-protocol-v4";
import { AttachmentUploadRegistry } from "../src/orvlet-protocol-v4/attachment-upload-registry.ts";

const BYTES = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
const CHECKSUM = `sha256:${createHash("sha256").update(BYTES).digest("hex")}`;

function params(overrides: Record<string, unknown> = {}) {
  return {
    connectionId: "connection-1",
    sessionId: "session-1",
    uploadId: "upload-1",
    fileName: "photo.png",
    mime: "image/png",
    totalBytes: BYTES.byteLength,
    totalChunks: 1,
    checksum: CHECKSUM,
    ...overrides,
  } as Parameters<AttachmentUploadRegistry["begin"]>[0];
}

function chunkParams(overrides: Record<string, unknown> = {}) {
  return {
    ...params(),
    chunkIndex: 0,
    dataBase64: Buffer.from(BYTES).toString("base64"),
    ...overrides,
  } as Parameters<AttachmentUploadRegistry["chunk"]>[0];
}

function createRegistry(put: (sessionId: string) => Promise<{ ref: string }>) {
  return new AttachmentUploadRegistry({ now: () => 1, putSessionAttachment: async (sessionId) => put(sessionId) });
}

function staged(registry: AttachmentUploadRegistry) {
  registry.begin(params());
  registry.chunk(chunkParams());
}

for (const [label, prune, replace] of [
  ["expiry checked at completion", false, false],
  ["TTL prune during commit", true, false],
  ["TTL prune and replacement", true, true],
] as const) {
  test(`row3152 registry: ${label} cannot restore committed authority`, async () => {
    let now = 1;
    let release!: () => void;
    let entered!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const registry = new AttachmentUploadRegistry({ now: () => now, putSessionAttachment: async () => {
      entered(); await gate; return { ref: "orvlet-artifact://session-1/expired-orphan" };
    } });
    staged(registry);
    const result = registry.commit(params()).then(() => null, (error: unknown) => error);
    await started;
    now += PROTOCOL_V4_LIMITS.attachmentUploadTtlMs + 1;
    if (prune) registry.pruneExpired();
    const replacement = replace ? registry.begin(params()) : undefined;
    release();
    assert.match(String(await result), /uploadNotFound/u);
    if (replacement) assert.deepEqual(replacement, { uploadId: "upload-1", state: "staging", nextChunkIndex: 0 });
    assert.deepEqual(registry.begin(params()), { uploadId: "upload-1", state: "staging", nextChunkIndex: 0 });
  });
}

test("row3152 registry: a successful commit remains idempotent", async () => {
  let writes = 0;
  const registry = createRegistry(async () => {
    writes++;
    return { ref: "orvlet-artifact://session-1/committed" };
  });
  staged(registry);
  assert.deepEqual(await registry.commit(params()), { ref: "orvlet-artifact://session-1/committed" });
  assert.deepEqual(await registry.commit(params()), { ref: "orvlet-artifact://session-1/committed" });
  assert.equal(writes, 1);
  assert.deepEqual(registry.begin(params()), {
    uploadId: "upload-1", state: "committed", nextChunkIndex: 1, ref: "orvlet-artifact://session-1/committed",
  });
});

for (const clear of ["session", "connection", "all"] as const) {
  test(`row3152 registry: ${clear} clear during the awaited commit cannot republish authority`, async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let started!: () => void;
    const entered = new Promise<void>((resolve) => { started = resolve; });
    const registry = createRegistry(async (sessionId) => {
      started();
      await gate;
      return { ref: `orvlet-artifact://${sessionId}/late-orphan` };
    });
    staged(registry);
    const committing = registry.commit(params());
    await entered;
    if (clear === "session") registry.clearSession("session-1");
    else if (clear === "connection") registry.clearConnection("connection-1");
    else registry.clear();
    // A replacement upload for the same key must stay staging, never inherit the old commit.
    const resumed = registry.begin(params());
    assert.equal(resumed.state, "staging");
    assert.equal(resumed.nextChunkIndex, 0);
    release();
    await assert.rejects(committing, /uploadNotFound/u);
    assert.deepEqual(registry.begin(params()), { uploadId: "upload-1", state: "staging", nextChunkIndex: 0 });
  });
}

test("row3152 registry: a replacement begin after clear is not overwritten by a late commit", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  const registry = createRegistry(async (sessionId) => {
    started();
    await gate;
    return { ref: `orvlet-artifact://${sessionId}/late-orphan` };
  });
  staged(registry);
  const committing = registry.commit(params());
  await entered;
  registry.clearSession("session-1");
  registry.begin(params());
  release();
  await assert.rejects(committing, /uploadNotFound/u);
  assert.deepEqual(registry.begin(params()), { uploadId: "upload-1", state: "staging", nextChunkIndex: 0 });
});
