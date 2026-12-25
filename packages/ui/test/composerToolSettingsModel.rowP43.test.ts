import assert from "node:assert/strict";
import test from "node:test";
import { buildComposerToolRows, composerToolPatch } from "../src/v4/composer/composerToolSettingsModel.js";

test("rows use the Settings defaults", () => {
  const rows = buildComposerToolRows({}, { remote: false });
  assert.deepEqual(
    rows.map((r) => [r.id, r.checked]),
    [["webSearch", true], ["computerUse", false], ["browser", false], ["memory", false]],
  );
});

test("Computer Use is hidden for remote workspaces", () => {
  assert.equal(buildComposerToolRows({}, { remote: true }).some((r) => r.id === "computerUse"), false);
});

test("web search toggle keeps other stored keys", () => {
  assert.deepEqual(composerToolPatch("webSearch", false, { webSearch: { backend: "brave" } }), {
    webSearch: { backend: "brave", useProviderSearch: false },
  });
  assert.deepEqual(composerToolPatch("memory", true, {}), { memoryEnabled: true });
});
