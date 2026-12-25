import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_MAX_IMAGE_BYTES, filterShellTools, imageExceedsCap, normalizeMaxImageBytes } from "./chat-shell-image-cap.js";

test("shell switch removes only shell tools", () => {
  const tools = [{ name: "Bash" }, { name: "read" }, { name: "shell" }];
  assert.deepEqual(filterShellTools(tools, false).map((t) => t.name), ["read"]);
  assert.equal(filterShellTools(tools, true).length, 3);
});
test("image cap clamps and compares", () => {
  assert.equal(normalizeMaxImageBytes("x"), DEFAULT_MAX_IMAGE_BYTES);
  assert.equal(normalizeMaxImageBytes(1), 64 * 1024);
  assert.equal(imageExceedsCap(DEFAULT_MAX_IMAGE_BYTES + 1, undefined), true);
  assert.equal(imageExceedsCap(1000, undefined), false);
});
