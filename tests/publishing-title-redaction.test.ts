// specs/publishing.md: the title is redacted before it is cut to length, so a secret that
// straddles the 200-character limit is still replaced rather than leaking in part.
import assert from "node:assert/strict";
import test from "node:test";
import { scanPublishFiles } from "../packages/shared/src/publishing.ts";

test("a token that straddles the title length limit is redacted, not partly kept", () => {
  const token = `ghp_${"abcdefghijklmnopqrstuvwxyz0123456789".slice(0, 36)}`;
  const scan = scanPublishFiles([{ path: "notes.md", dataBase64: Buffer.from("hello").toString("base64") }], "gist", `${"x".repeat(180)} ${token}`);
  assert.equal(scan.title.includes("ghp_"), false, scan.title);
  assert.ok(scan.titleRedactions >= 1);
  assert.ok(scan.title.length <= 200);
});
