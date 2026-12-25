import assert from "node:assert/strict";
import test from "node:test";
import { appSettingsSchema } from "@orvlet/shared";

test("raw config editing: valid JSON object parses and formats", () => {
  const sampleConfig = {
    locale: "en",
    recentProjects: ["/Users/testuser/project"],
    voiceCustomVocabulary: ["Orvlet", "Kubernetes"],
    selectedMicrophone: "default",
  };

  const serialized = JSON.stringify(sampleConfig, null, 2);
  const parsed = JSON.parse(serialized);
  assert.deepEqual(parsed, sampleConfig);

  const validated = appSettingsSchema.safeParse(parsed);
  assert.equal(validated.success, true);
  if (validated.success) {
    assert.deepEqual(validated.data.voiceCustomVocabulary, ["Orvlet", "Kubernetes"]);
    assert.equal(validated.data.selectedMicrophone, "default");
  }
});

test("raw config editing: invalid JSON strings are rejected", () => {
  const badJson1 = "{ bad json }";
  assert.throws(() => JSON.parse(badJson1), SyntaxError);

  const badJson2 = '{"trailingComma": true,}';
  assert.throws(() => JSON.parse(badJson2), SyntaxError);
});

test("raw config editing: non-object configurations are refused", () => {
  const isPlainObject = (val: unknown): val is Record<string, unknown> =>
    typeof val === "object" && val !== null && !Array.isArray(val);

  assert.equal(isPlainObject([1, 2, 3]), false);
  assert.equal(isPlainObject("string"), false);
  assert.equal(isPlainObject(null), false);
  assert.equal(isPlainObject({ valid: true }), true);
});
