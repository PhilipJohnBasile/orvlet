import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { appSettingsPatchSchema, appSettingsSchema } from "../packages/shared/src/validationAppSettings.ts";
import { applyManagedPolicy, loadManagedPolicySettings } from "../packages/services/src/setting/managedPolicy.ts";
import { buildRemoteSettingsPatch } from "../packages/shared/src/remote-settings-sync.ts";

test("app lock settings default off and leave the five-minute timeout to the runtime", () => {
  const settings = appSettingsSchema.parse({});
  assert.equal(settings.appLockEnabled, undefined);
  assert.equal(settings.appLockIdleMinutes, undefined);
});

test("app lock setting patches accept bounded whole-minute values only", () => {
  assert.equal(appSettingsPatchSchema.safeParse({ appLockEnabled: true }).success, true);
  for (const value of [1, 5, 60]) {
    assert.equal(appSettingsPatchSchema.safeParse({ appLockIdleMinutes: value }).success, true);
  }
  for (const value of [0, 1.5, 61, "5"]) {
    assert.equal(appSettingsPatchSchema.safeParse({ appLockIdleMinutes: value }).success, false);
  }
  assert.equal(appSettingsPatchSchema.safeParse({ appLockEnabled: "yes" }).success, false);
});

test("invalid stored app lock fields fall back individually and preserve unrelated settings", () => {
  const settings = appSettingsSchema.parse({
    appLockEnabled: "yes",
    appLockIdleMinutes: 61,
    terminalSuggestFixes: true,
  });
  assert.equal(settings.appLockEnabled, undefined);
  assert.equal(settings.appLockIdleMinutes, undefined);
  assert.equal(settings.terminalSuggestFixes, true);
});

test("managed policy can force app lock settings and reports both keys as locked", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-app-lock-policy-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const policyPath = join(directory, "managed-settings.json");
  await writeFile(policyPath, JSON.stringify({ appLockEnabled: true, appLockIdleMinutes: 10 }));

  const result = await loadManagedPolicySettings(policyPath);
  assert.deepEqual(result.managedKeys, ["appLockEnabled", "appLockIdleMinutes"]);
  const effective = applyManagedPolicy(appSettingsSchema.parse({}), result.policy);
  assert.equal(effective.settings.appLockEnabled, true);
  assert.equal(effective.settings.appLockIdleMinutes, 10);
  assert.deepEqual(effective.lockedKeys, ["appLockEnabled", "appLockIdleMinutes"]);
});

test("app lock settings stay on this Mac during explicit remote-settings sync", () => {
  const result = buildRemoteSettingsPatch(
    { appLockEnabled: true, appLockIdleMinutes: 10 },
    { appLockEnabled: false, appLockIdleMinutes: 5 },
  );
  assert.deepEqual(result, { patch: {}, changes: [] });
});
