import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  FILE_MENTION_CONTENTS_MAX_BYTES,
  fileMentionCost,
  fileMentionDestination,
  normalizeFileMentionMode,
  parseFileMentionDestination,
  refuseContentsPath,
} from "../src/file-mention-mode.js";

describe("file mention modes", () => {
  it("round-trips a contents destination and keeps path links plain", () => {
    assert.equal(fileMentionDestination("src/a b.ts", "path"), undefined);
    const destination = fileMentionDestination("src/a b.ts", "contents")!;
    assert.deepEqual(parseFileMentionDestination(destination), { mode: "contents", relativePath: "src/a b.ts" });
    assert.equal(parseFileMentionDestination("./src/a.ts"), undefined);
  });
  it("falls back to path only for an unknown mode", () => {
    assert.equal(normalizeFileMentionMode("nope"), "path");
    assert.equal(normalizeFileMentionMode("summary"), "summary");
  });
  it("refuses outside-workspace, secret and binary files", () => {
    assert.equal(refuseContentsPath("../x.txt")?.reason, "outside-workspace");
    assert.equal(refuseContentsPath("/etc/passwd")?.reason, "outside-workspace");
    assert.equal(refuseContentsPath("config/.env.local")?.reason, "secret");
    assert.equal(refuseContentsPath("keys/server.pem")?.reason, "secret");
    assert.equal(refuseContentsPath("a/logo.png")?.reason, "binary");
    assert.equal(refuseContentsPath("src/main.ts"), undefined);
  });
  it("estimates cost per mode and marks truncation", () => {
    assert.ok(fileMentionCost({ mode: "path", relativePath: "a.ts", sizeBytes: 9999 }).tokens < 10);
    const small = fileMentionCost({ mode: "contents", relativePath: "a.ts", sizeBytes: 400 });
    assert.deepEqual({ tokens: small.tokens, truncated: small.truncated, basis: small.basis }, { tokens: 100, truncated: false, basis: "estimate" });
    const big = fileMentionCost({ mode: "contents", relativePath: "a.ts", sizeBytes: 500_000 });
    assert.equal(big.truncated, true);
    assert.equal(big.tokens, FILE_MENTION_CONTENTS_MAX_BYTES / 4);
    assert.equal(fileMentionCost({ mode: "summary", relativePath: "a.ts", sizeBytes: 10 }).available, false);
    assert.equal(fileMentionCost({ mode: "contents", relativePath: "a.png", sizeBytes: 10 }).available, false);
  });
});
