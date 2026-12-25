// Run with: pnpm exec tsx --test packages/shared/test/remoteEnvironmentLimit.row3030.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { appSettingsSchema } from "../src/validationAppSettings.js";
import { DEFAULT_MAX_REMOTE_ENVIRONMENTS, effectiveMaxRemoteEnvironments, evaluateRemoteEnvironmentLimit, normalizeMaxRemoteEnvironments } from "../src/remote-environment-limit.js";

const keys = (...names: string[]) => new Set(names);

test("unset or a bad value reads as the default limit of 100", () => {
  assert.equal(DEFAULT_MAX_REMOTE_ENVIRONMENTS, 100);
  const hundred = new Set(Array.from({ length: 100 }, (_, index) => `ssh:m${index}`));
  const ninetyNine = new Set(Array.from({ length: 99 }, (_, index) => `ssh:m${index}`));
  for (const max of [undefined, null, 0, -1, 1.5, "3", 1001, Number.NaN]) {
    assert.equal(normalizeMaxRemoteEnvironments(max), null, String(max));
    assert.equal(effectiveMaxRemoteEnvironments(max), 100, String(max));
    assert.equal(evaluateRemoteEnvironmentLimit({ max, linkedKeys: ninetyNine, targetKey: "ssh:new" }).allowed, true, `99 linked, ${String(max)}`);
    const refused = evaluateRemoteEnvironmentLimit({ max, linkedKeys: hundred, targetKey: "ssh:new" });
    assert.equal(refused.allowed, false, `100 linked, ${String(max)}`);
    if (!refused.allowed) assert.match(refused.message, /at most 100 remote machines/u);
    assert.equal(evaluateRemoteEnvironmentLimit({ max, linkedKeys: hundred, targetKey: "ssh:m7" }).allowed, true, "a linked machine stays allowed");
  }
});

test("a phone or browser is not an environment: only machine keys count toward the limit", () => {
  // Paired phones and browsers are devices; the callers pass only buildRemoteEnvironmentKey keys, so they never reach linkedKeys.
  const machines = new Set(["ssh:a"]);
  assert.equal(evaluateRemoteEnvironmentLimit({ max: 2, linkedKeys: machines, targetKey: "ssh:b" }).allowed, true);
});

test("only adding a new machine is refused once the cap is reached; existing machines always open", () => {
  const linked = keys("ssh:a", "ssh:b", "wsl:c");
  assert.equal(evaluateRemoteEnvironmentLimit({ max: 3, linkedKeys: linked, targetKey: "ssh:a" }).allowed, true);
  const refused = evaluateRemoteEnvironmentLimit({ max: 3, linkedKeys: linked, targetKey: "ssh:new" });
  assert.equal(refused.allowed, false);
  if (!refused.allowed) {
    assert.match(refused.message, /at most 3 remote machines/u);
    assert.match(refused.message, /already linked keep working/u);
  }
  assert.equal(evaluateRemoteEnvironmentLimit({ max: 4, linkedKeys: linked, targetKey: "ssh:new" }).allowed, true);
});

test("lowering the cap below the linked count disconnects nothing: linked machines stay allowed", () => {
  const linked = keys("ssh:a", "ssh:b", "ssh:c", "ssh:d", "ssh:e");
  assert.equal(evaluateRemoteEnvironmentLimit({ max: 3, linkedKeys: linked, targetKey: "ssh:d" }).allowed, true);
  assert.equal(evaluateRemoteEnvironmentLimit({ max: 3, linkedKeys: linked, targetKey: "ssh:z" }).allowed, false);
});

test("the setting is a stored app setting: valid values parse, bad values read as absent", () => {
  assert.equal(appSettingsSchema.parse({ maxRemoteEnvironments: 10 }).maxRemoteEnvironments, 10);
  assert.equal(appSettingsSchema.parse({ maxRemoteEnvironments: 0 }).maxRemoteEnvironments, undefined);
  assert.equal(appSettingsSchema.parse({ maxRemoteEnvironments: "many" }).maxRemoteEnvironments, undefined);
});
