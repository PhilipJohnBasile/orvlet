// Row 3209: the repository file's `[settings]` table is the repository tier of a layered setting.
// Run with: pnpm exec tsx --test packages/services/test/environmentSettings.row3209.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { parseEnvironmentFile, serializeEnvironmentDefinition } from "../src/environments/environmentFile.ts";

const FILE = `version = 1

[settings]
image_attachment_max_mb = 25
`;

test("row 3209: the repository file's settings table is parsed and validated", () => {
  const parsed = parseEnvironmentFile(FILE);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.definition.settings, { imageAttachmentMaxMb: 25 });
  assert.equal(parseEnvironmentFile("version = 1\n[settings]\nimage_attachment_max_mb = 0\n").ok, false);
  assert.equal(parseEnvironmentFile("version = 1\n[settings]\nimage_attachment_max_mb = 101\n").ok, false);
  assert.equal(parseEnvironmentFile("version = 1\n[settings]\nunknown = 1\n").ok, false);
});

test("row 3209: a settings table round-trips through the editor serializer", () => {
  const parsed = parseEnvironmentFile(FILE);
  if (!parsed.ok) throw new Error("fixture is invalid");
  const text = serializeEnvironmentDefinition(parsed.definition);
  const again = parseEnvironmentFile(text);
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.deepEqual(again.definition.settings, { imageAttachmentMaxMb: 25 });
});
