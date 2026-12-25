// Regression tests for specs/tool-approvals.md (Privacy): browser diagnostics never write full
// page URLs, query strings, fragments or embedded credentials.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  redactBrowserUrlForLog,
  redactBrowserUrlListForLog,
} from "../packages/desktop/src/main/browserView/browserUrlLogRedaction.ts";

test("browser URL log redaction keeps only origin, path length and a hash", () => {
  const url = "https://alice:hunter2@mail.example.com/inbox/42?token=abc123#message-7";
  const redacted = redactBrowserUrlForLog(url);
  assert.match(redacted, /^https:\/\/mail\.example\.com path=9 #[0-9a-f]{8}$/u);
  for (const secret of ["alice", "hunter2", "inbox", "token", "abc123", "message-7"]) {
    assert.equal(redacted.includes(secret), false, `${secret} leaked`);
  }
  assert.equal(redactBrowserUrlForLog(url), redacted, "hash is stable for correlation");
  assert.notEqual(redactBrowserUrlForLog(`${url}x`), redacted);
});

test("non-web and missing URLs are redacted too", () => {
  assert.equal(redactBrowserUrlForLog("about:blank"), "about:blank");
  assert.match(redactBrowserUrlForLog("file:///Users/me/secret.txt"), /^file: #[0-9a-f]{8}$/u);
  assert.match(redactBrowserUrlForLog("not a url with secret"), /^invalid-url#[0-9a-f]{8}$/u);
  assert.equal(redactBrowserUrlForLog(undefined), "none");
  assert.equal(
    redactBrowserUrlListForLog(["https://a.example/", "https://b.example/x?q=secret"]).includes("secret"),
    false,
  );
});

test("the browser guest manager does not log raw tab URLs when restoring", () => {
  const source = readFileSync(
    new URL("../packages/desktop/src/main/browserView/browserGuestManager.ts", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(source, /entries=\$\{JSON\.stringify/u);
  assert.doesNotMatch(source, /url=\$\{tab\.cachedUrl\}/u);
  assert.doesNotMatch(source, /shellUrl=\$\{tab\.cachedUrl\}/u);
  assert.doesNotMatch(source, /url=\$\{safeStr\(\(\) => guest\.getURL\(\)/u);
});
