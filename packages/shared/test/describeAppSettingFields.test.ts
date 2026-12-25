// specs/ui-redesign.md "P0-1". Run: pnpm exec tsx --test packages/shared/test/describeAppSettingFields.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { describeAppSettingFields } from "../src/validationAppSettings.ts";

test("the schema is described: switches, choices and the layout key", () => {
  const fields = describeAppSettingFields();
  assert.ok(fields.length > 100, `${fields.length} keys`);
  assert.equal(new Set(fields.map((field) => field.key)).size, fields.length);
  const byKey = new Map(fields.map((field) => [field.key, field]));
  assert.deepEqual(byKey.get("companionPetEnabled"), { key: "companionPetEnabled", kind: "boolean" });
  assert.deepEqual(byKey.get("uiLayout"), { key: "uiLayout", kind: "enum", options: ["classic", "new"] });
  assert.equal(byKey.get("recentProjects")?.kind, "other");
});
