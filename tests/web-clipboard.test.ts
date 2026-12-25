import assert from "node:assert/strict";
import test from "node:test";
import { createWebClipboard } from "../packages/web/src/webClipboard.js";

test("web copy calls the browser clipboard only on invocation and retains its receiver", async () => {
  const writes: string[] = [];
  const clipboard = { writeText(text: string) {
    assert.strictEqual(this, clipboard);
    writes.push(text);
    return Promise.resolve();
  } };
  const platform = createWebClipboard(clipboard);
  assert.deepEqual(writes, []);
  const result = platform.writeClipboardText!("Current answer");
  assert.deepEqual(writes, ["Current answer"], "write starts in the user's activation turn");
  await result;
});

test("an unavailable web clipboard leaves the optional operation absent", () => {
  assert.equal(createWebClipboard(undefined).writeClipboardText, undefined);
});

test("clipboard rejection is returned unchanged without retrying", async () => {
  let calls = 0;
  const rejection = new Error("Permission denied");
  const platform = createWebClipboard({ writeText() {
    calls += 1;
    return Promise.reject(rejection);
  } });
  await assert.rejects(platform.writeClipboardText!("Current answer"), (error) => error === rejection);
  assert.equal(calls, 1);
});
