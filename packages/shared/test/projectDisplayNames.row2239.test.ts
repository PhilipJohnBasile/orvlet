// Run with: pnpm exec tsx --test packages/shared/test/projectDisplayNames.row2239.test.ts
// Row 2239 — the `projectDisplayNames` settings record parses, trims, and rejects bad values.
import assert from "node:assert/strict";
import test from "node:test";
import { appSettingsPatchSchema as userSettingsPatchSchema } from "../src/validationAppSettings.js";

test("accepts a record of trimmed names", () => {
  const parsed = userSettingsPatchSchema.parse({
    projectDisplayNames: { "/Users/testuser/git/Orvlet": "  My App  ", "ssh://h/p": "Remote" },
  });
  assert.deepEqual(parsed.projectDisplayNames, {
    "/Users/testuser/git/Orvlet": "My App",
    "ssh://h/p": "Remote",
  });
});

test("an empty record is valid (all names cleared)", () => {
  assert.deepEqual(userSettingsPatchSchema.parse({ projectDisplayNames: {} }).projectDisplayNames, {});
});

test("rejects empty and over-long values and non-string records", () => {
  assert.throws(() => userSettingsPatchSchema.parse({ projectDisplayNames: { "/a": " " } }));
  assert.throws(() =>
    userSettingsPatchSchema.parse({ projectDisplayNames: { "/a": "x".repeat(101) } }),
  );
  assert.equal(
    userSettingsPatchSchema.parse({ projectDisplayNames: { "/a": "x".repeat(100) } }).projectDisplayNames?.["/a"]?.length,
    100,
    "100 characters is the longest name a rename can save",
  );
  assert.throws(() => userSettingsPatchSchema.parse({ projectDisplayNames: ["/a"] }));
});

test("a name saved before the 100-character limit (up to 120) is still read", async () => {
  const { appSettingsSchema } = await import("../src/validationAppSettings.js");
  const parsed = appSettingsSchema.parse({ projectDisplayNames: { "/old": "y".repeat(110) } });
  assert.equal(parsed.projectDisplayNames?.["/old"]?.length, 110);
});
