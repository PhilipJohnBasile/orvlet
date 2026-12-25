import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import type { FilePart } from "@orvlet/contracts";
import { TASK_SHARE_MAX_ATTACHMENT_BYTES } from "@orvlet/shared/taskShare";
import {
  createTaskShareAttachmentRecovery,
  legacyAttachmentReference,
} from "../src/orvlet-protocol-v4/task-share-attachment-recovery.ts";

const SESSION = "task";
const MESSAGE = "message-1";

function filePart(overrides: Partial<FilePart> = {}): FilePart {
  return {
    id: "part-1",
    sessionID: SESSION,
    messageID: MESSAGE,
    type: "file",
    mime: "image/png",
    filename: "photo.png",
    url: "orvlet-artifact://task/stored",
    metadata: { artifactUri: "orvlet-artifact://task/stored", sizeBytes: 9999 },
    ...overrides,
  } as FilePart;
}

function fixture(part: FilePart, options: {
  actualBytes?: number;
  artifactMediaType?: string;
  statBytes?: number;
  fileBytes?: Uint8Array;
  fileError?: Error;
  stableReadVerified?: boolean;
} = {}) {
  let pathReads = 0;
  let writes = 0;
  let ranges = 0;
  let stats = 0;
  const actualBytes = options.actualBytes ?? 40;
  const artifact = "orvlet-artifact://task/served-copy";
  const recovery = createTaskShareAttachmentRecovery({
    sessionId: SESSION,
    messageWithParts: async (input) => {
      assert.deepEqual(input, { sessionID: SESSION, messageID: MESSAGE });
      return { parts: [part] };
    },
    artifactStore: {
      statToolResultArtifact: async () => {
        stats++;
        return {
          uri: artifact,
          bytes: options.statBytes ?? Math.ceil(actualBytes / 3) * 4,
          contentType: "text/plain",
        };
      },
      async readPromptArtifactRange(request) {
        assert.ok(this, "artifact reader retains its owning store receiver");
        ranges++;
        assert.deepEqual(request, { uri: "orvlet-artifact://task/stored", offset: 0, limit: 1 });
        return {
          bytes: new Uint8Array([1]),
          totalBytes: actualBytes,
          mediaType: options.artifactMediaType ?? "image/png",
          binding: "stable",
        };
      },
      writeToolResultArtifact: async (request) => {
        writes++;
        assert.equal(request.sessionId, SESSION);
        assert.equal(request.toolName, "task-share:recovery");
        assert.ok(request.content.startsWith("data:"));
        return { id: "served-copy", uri: artifact, bytes: request.content.length, contentType: "text/plain", createdAt: new Date() };
      },
    },
    fileSystemPort: {
      readBinaryFile: async (request) => {
        pathReads++;
        assert.ok(request.maxBytes <= TASK_SHARE_MAX_ATTACHMENT_BYTES);
        assert.equal(request.requireStableIdentity, true);
        if (options.fileError) throw options.fileError;
        return {
          content: options.fileBytes ?? new Uint8Array([1, 2, 3, 4, 5]),
          bytesRead: (options.fileBytes ?? new Uint8Array([1, 2, 3, 4, 5])).byteLength,
          ...(options.stableReadVerified === false ? {} : { stableIdentityVerified: true }),
        };
      },
    },
    traceContext: undefined,
  });
  return {
    recovery,
    artifact,
    get pathReads() { return pathReads; },
    get writes() { return writes; },
    get ranges() { return ranges; },
    get stats() { return stats; },
  };
}

test("row3152 recovery: a pasted image advertises the served artifact size, not its data-URL metadata", async () => {
  const pastedDataUrlLength = 4 * Math.ceil(31 / 3);
  const part = filePart({ metadata: { artifactUri: "orvlet-artifact://task/stored", sizeBytes: pastedDataUrlLength, image: { resized: true } } });
  const f = fixture(part, { actualBytes: 31 });
  const [resolved] = await f.recovery.resolveStoredReferences(MESSAGE, [0]);
  assert.equal(resolved?.available, true);
  if (!resolved || !resolved.available) throw new Error("expected available");
  assert.equal(resolved.ref, "orvlet-artifact://task/stored");
  assert.equal(resolved.bytes, 31, "advertised size is the decoded artifact length");
  assert.equal(resolved.provenance, "stored");
  assert.equal(resolved.prepared, true);
  assert.equal(f.pathReads, 0, "a canonical artifact never reads the original path");
  assert.deepEqual(await f.recovery.resolveRead(MESSAGE, 0, "orvlet-artifact://task/stored"),
    { ref: "orvlet-artifact://task/stored", mime: "image/png" });
  await assert.rejects(f.recovery.resolveRead(MESSAGE, 0, "orvlet-artifact://task/other"), /changed/u);
});

test("row3152 recovery: exact persisted legacy reference is copied once and preserves the original", async () => {
  const original = new Uint8Array([10, 20, 30, 40, 50]);
  const digest = createHash("sha256").update(original).digest("hex");
  const part = filePart({
    url: "/Users/owner/Documents/legacy.bin",
    source: { type: "file", path: "/Users/owner/Documents/legacy.bin", text: { value: "legacy.bin", start: 0, end: 10 } },
    mime: "application/octet-stream",
    metadata: { originalUrl: "/Users/owner/Documents/legacy.bin", sizeBytes: 5, sha256: digest, storageKind: "local_ref" },
  });
  const f = fixture(part, { fileBytes: original });
  const first = await f.recovery.resolveStoredReferences(MESSAGE, [0]);
  assert.deepEqual(first, [{
    attachmentIndex: 0,
    available: true,
    ref: f.artifact,
    mime: "application/octet-stream",
    bytes: 5,
    provenance: "recovered-legacy",
    prepared: false,
  }]);
  assert.equal(f.pathReads, 1);
  assert.equal(f.writes, 1);
  const second = await f.recovery.resolveStoredReferences(MESSAGE, [0]);
  assert.deepEqual(second, first);
  assert.equal(f.pathReads, 1, "the recovered copy is cached for the link's lifetime");
  assert.equal(f.writes, 1);
  assert.deepEqual(await f.recovery.resolveRead(MESSAGE, 0, f.artifact),
    { ref: f.artifact, mime: "application/octet-stream" });
  await assert.rejects(f.recovery.resolveRead(MESSAGE, 0, "/Users/owner/Documents/legacy.bin"), /changed/u);
});

test("row3152 recovery: missing, changed, oversized or unhashed legacy originals are honest unavailability", async () => {
  const missing = fixture(filePart({ url: "/missing/file", metadata: { originalUrl: "/missing/file", sizeBytes: 5 } }), { fileError: new Error("ENOENT") });
  assert.deepEqual(await missing.recovery.resolveStoredReferences(MESSAGE, [0]), [{
    attachmentIndex: 0, available: false, mime: "image/png", bytes: 5,
  }]);
  assert.equal(missing.writes, 0);

  const changed = fixture(filePart({ url: "/changed/file", metadata: { originalUrl: "/changed/file", sizeBytes: 99 } }), { fileBytes: new Uint8Array([1]) });
  assert.equal((await changed.recovery.resolveStoredReferences(MESSAGE, [0]))[0]?.available, false);
  const badHash = fixture(filePart({ url: "/changed/hash", metadata: { originalUrl: "/changed/hash", sizeBytes: 5, sha256: "0".repeat(64) } }), { fileBytes: new Uint8Array([1, 2, 3, 4, 5]) });
  assert.equal((await badHash.recovery.resolveStoredReferences(MESSAGE, [0]))[0]?.available, false);

  const huge = fixture(filePart({ metadata: { artifactUri: "orvlet-artifact://task/stored", sizeBytes: 5 } }), { statBytes: TASK_SHARE_MAX_ATTACHMENT_BYTES * 2 });
  assert.equal((await huge.recovery.resolveStoredReferences(MESSAGE, [0]))[0]?.available, false);
  assert.equal(huge.ranges, 0, "an oversized encoded artifact is refused before a full scan");
});

test("row3152 recovery: foreign or non-path references never become legacy reads", async () => {
  const foreign = fixture(filePart({
    url: "orvlet-artifact://other/stored",
    source: { type: "file", path: "/Users/owner/picture.png", text: { value: "picture.png", start: 0, end: 11 } },
    metadata: { artifactUri: "orvlet-artifact://other/stored", originalUrl: "/Users/owner/picture.png" },
  }));
  assert.deepEqual(await foreign.recovery.resolveStoredReferences(MESSAGE, [0]), []);
  assert.equal(foreign.pathReads, 0);

  const remote = filePart({ url: "https://example.invalid/picture.png", metadata: { originalUrl: "https://example.invalid/picture.png" } });
  assert.equal(legacyAttachmentReference(remote), null);
  const data = filePart({ url: "data:image/png;base64,AAAA", metadata: {} });
  assert.equal(legacyAttachmentReference(data), null);
  const relative = filePart({ url: "relative/picture.png", metadata: { originalUrl: "relative/picture.png" } });
  assert.equal(legacyAttachmentReference(relative), null);
});

for (const [label, overrides] of [
  ["hosted URL with local source", { url: "https://example.invalid/a", metadata: {}, source: { type: "file", path: "/owner/private", text: { value: "private", start: 0, end: 7 } } }],
  ["data URL with local original", { url: "data:image/png;base64,AAAA", metadata: { originalUrl: "/owner/private" } }],
  ["owned artifact beside foreign URL", { url: "orvlet-artifact://other/stored", metadata: { artifactUri: "orvlet-artifact://task/stored" } }],
  ["owned URL beside foreign artifact", { url: "orvlet-artifact://task/stored", metadata: { artifactUri: "orvlet-artifact://other/stored" } }],
  ["owned artifact beside foreign original", { metadata: { artifactUri: "orvlet-artifact://task/stored", originalUrl: "orvlet-artifact://other/stored" } }],
] as const) {
  test(`row3152 recovery: mixed references refuse ${label}`, async () => {
    const f = fixture(filePart(overrides as Partial<FilePart>));
    assert.deepEqual(await f.recovery.resolveStoredReferences(MESSAGE, [0]), []);
    await assert.rejects(f.recovery.resolveRead(MESSAGE, 0, "orvlet-artifact://task/stored"), /no stored sharing copy/u);
    assert.equal(f.pathReads, 0);
    assert.equal(f.writes, 0);
    assert.equal(f.ranges, 0);
  });
}

test("row3152 recovery: canonical nonlocal provenance never becomes a local read", async () => {
  const f = fixture(filePart({ metadata: { artifactUri: "orvlet-artifact://task/stored", originalUrl: "https://example.invalid/original" } }));
  assert.equal((await f.recovery.resolveStoredReferences(MESSAGE, [0]))[0]?.available, true);
  assert.equal(f.pathReads, 0);
  assert.equal(f.writes, 0);
});

test("row3152 recovery: recorded prefixed digests are enforced and unsupported read owners fail closed", async () => {
  const bytes = new Uint8Array([1, 2, 3, 4, 5]);
  const digest = createHash("sha256").update(bytes).digest("hex");
  const part = filePart({ url: "/owner/original", metadata: { sizeBytes: 5, sha256: `sha256:${digest}` } });
  assert.equal((await fixture(part, { fileBytes: bytes }).recovery.resolveStoredReferences(MESSAGE, [0]))[0]?.available, true);
  const wrong = fixture(filePart({ ...part, metadata: { sizeBytes: 5, sha256: `sha256:${"0".repeat(64)}` } }), { fileBytes: bytes });
  assert.equal((await wrong.recovery.resolveStoredReferences(MESSAGE, [0]))[0]?.available, false);
  assert.equal(wrong.writes, 0);
  const unsupported = fixture(part, { fileBytes: bytes, stableReadVerified: false });
  assert.equal((await unsupported.recovery.resolveStoredReferences(MESSAGE, [0]))[0]?.available, false);
  assert.equal(unsupported.writes, 0);
  const malformed = fixture(filePart({ ...part, metadata: { sizeBytes: 5, sha256: "not-a-digest" } }), { fileBytes: bytes });
  assert.equal((await malformed.recovery.resolveStoredReferences(MESSAGE, [0]))[0]?.available, false);
  assert.equal(malformed.writes, 0);
});

test("row3152 recovery: malformed provenance cannot reuse an earlier recovered copy", async () => {
  const part = filePart({ url: "/owner/original", metadata: { sizeBytes: 5 } });
  const f = fixture(part);
  assert.equal((await f.recovery.resolveStoredReferences(MESSAGE, [0]))[0]?.available, true);
  part.metadata!.sha256 = "invalid-digest";
  assert.equal((await f.recovery.resolveStoredReferences(MESSAGE, [0]))[0]?.available, false);
  assert.equal(f.writes, 1, "a rejected metadata revision does not write a new copy");
});

test("row3152 recovery: a foreign part identity or wrong persisted index has no discovery authority", async () => {
  const foreign = fixture(filePart({ sessionID: "other" }));
  assert.deepEqual(await foreign.recovery.resolveStoredReferences(MESSAGE, [0]), []);
  const wrongMessage = fixture(filePart({ messageID: "other" }));
  assert.deepEqual(await wrongMessage.recovery.resolveStoredReferences(MESSAGE, [0]), []);
  const missing = fixture(filePart());
  assert.deepEqual(await missing.recovery.resolveStoredReferences(MESSAGE, [1]), []);
  assert.equal(missing.ranges, 0);
});
