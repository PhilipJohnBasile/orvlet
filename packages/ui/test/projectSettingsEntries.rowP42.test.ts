import assert from "node:assert/strict";
import test from "node:test";
import { projectSettingsEntries } from "../src/v4/project/projectSettingsEntries.js";

test("local projects get the five sections", () => {
  assert.deepEqual(projectSettingsEntries({ remote: false }).map((e) => e.section), ["git", "projectFolders", "environments", "instructionsRules", "modelProvider"]);
});
test("remote projects get none", () => {
  assert.deepEqual(projectSettingsEntries({ remote: true }), []);
});
