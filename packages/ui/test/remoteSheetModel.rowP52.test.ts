import assert from "node:assert/strict";
import test from "node:test";
import { normalizeRemoteSheetTab, remoteSheetTabs } from "../src/v4/remote/remoteSheetModel.js";

test("two tabs in order", () => {
  assert.deepEqual(remoteSheetTabs().map((t) => t.id), ["remote", "channels"]);
});

test("unknown tab falls back to remote", () => {
  assert.equal(normalizeRemoteSheetTab("channels"), "channels");
  assert.equal(normalizeRemoteSheetTab("x"), "remote");
  assert.equal(normalizeRemoteSheetTab(undefined), "remote");
});
