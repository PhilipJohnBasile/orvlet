import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSettingService } from "../src/setting/settingService.js";
import {
  loadManagedPolicySettings,
  applyManagedPolicy,
  stripManagedKeysFromPatch,
} from "../src/setting/managedPolicy.js";

async function withManagedPolicyFixture(
  t: test.TestContext,
  initialUser: Record<string, unknown>,
  managedPolicy: Record<string, unknown> | null,
) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-managed-home-"));
  const prevHome = process.env.ORVLET_DESKTOP_HOME_DIR;
  const prevPolicy = process.env.ORVLET_MANAGED_POLICY_FILE;

  process.env.ORVLET_DESKTOP_HOME_DIR = home;

  let policyFile: string | undefined;
  if (managedPolicy !== null) {
    policyFile = join(home, "managed-policy.json");
    await writeFile(policyFile, JSON.stringify(managedPolicy, null, 2));
    process.env.ORVLET_MANAGED_POLICY_FILE = policyFile;
  } else {
    delete process.env.ORVLET_MANAGED_POLICY_FILE;
  }

  const v2Dir = join(home, ".orvlet", "v2");
  await mkdir(v2Dir, { recursive: true });
  const userFile = join(v2Dir, "setting.json");
  await writeFile(userFile, JSON.stringify(initialUser, null, 2));

  t.after(async () => {
    if (prevHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = prevHome;

    if (prevPolicy === undefined) delete process.env.ORVLET_MANAGED_POLICY_FILE;
    else process.env.ORVLET_MANAGED_POLICY_FILE = prevPolicy;

    await rm(home, { recursive: true, force: true });
  });

  return { home, userFile, policyFile };
}

test("managed policy file: loads locked settings and identifies managed keys", async (t) => {
  const { policyFile } = await withManagedPolicyFixture(t, {}, {
    computerUseEnabled: false,
    memoryEnabled: false,
  });

  const result = await loadManagedPolicySettings(policyFile);
  assert.equal(result.policy.computerUseEnabled, false);
  assert.equal(result.policy.memoryEnabled, false);
  assert.ok(result.managedKeys.includes("computerUseEnabled"));
  assert.ok(result.managedKeys.includes("memoryEnabled"));
});

test("managed policy file: overrides user setting.json on read", async (t) => {
  await withManagedPolicyFixture(
    t,
    { computerUseEnabled: true, memoryEnabled: true },
    { computerUseEnabled: false },
  );

  const service = createSettingService();
  const settings = await service.get();

  // computerUseEnabled is overridden by admin policy
  assert.equal(settings.computerUseEnabled, false);
  // memoryEnabled is unaffected by policy and retains user preference
  assert.equal(settings.memoryEnabled, true);

  const managed = await service.getManagedSettings();
  assert.equal(managed.computerUseEnabled, false);
  assert.equal(managed.memoryEnabled, undefined);
});

test("managed policy file: user update cannot override locked admin settings", async (t) => {
  await withManagedPolicyFixture(
    t,
    { computerUseEnabled: false, memoryEnabled: false },
    { computerUseEnabled: false },
  );

  const service = createSettingService();

  // Attempt to enable computerUseEnabled while updating memoryEnabled
  await service.update({ computerUseEnabled: true, memoryEnabled: true });

  const updated = await service.get();
  // computerUseEnabled remains locked to false
  assert.equal(updated.computerUseEnabled, false);
  // memoryEnabled is updated successfully
  assert.equal(updated.memoryEnabled, true);
});

test("stripManagedKeysFromPatch and applyManagedPolicy pure helpers", () => {
  const stripped = stripManagedKeysFromPatch(
    { computerUseEnabled: true, memoryEnabled: true },
    ["computerUseEnabled"],
  );
  assert.deepEqual(stripped, { memoryEnabled: true });

  const applied = applyManagedPolicy(
    { computerUseEnabled: true, memoryEnabled: true } as any,
    { computerUseEnabled: false },
  );
  assert.equal(applied.settings.computerUseEnabled, false);
  assert.equal(applied.settings.memoryEnabled, true);
  assert.deepEqual(applied.lockedKeys, ["computerUseEnabled"]);
});

test("managed policy file: { value, locked: false } is a default the user may change (row 3121)", async (t) => {
  const { userFile } = await withManagedPolicyFixture(
    t,
    {},
    {
      computerUseEnabled: { value: false, locked: true },
      memoryEnabled: { value: true, locked: false },
    },
  );
  const { readFile } = await import("node:fs/promises");
  const service = createSettingService();

  const first = await service.get();
  assert.equal(first.memoryEnabled, true, "administrator default overrides the built-in false value before the user chooses");
  assert.equal(first.computerUseEnabled, false, "locked entries still lock");
  assert.deepEqual(Object.keys(await service.getManagedSettings()), ["computerUseEnabled"], "only locked keys are reported as locked");

  // An unrelated update must not turn the default into a stored user choice.
  await service.update({ automaticUpdateCheckEnabled: false });
  const stored = JSON.parse(await readFile(userFile, "utf8")) as Record<string, unknown>;
  assert.equal("memoryEnabled" in stored, false, "the default is not baked into the user's file");

  // The user chooses; the choice wins over the default.
  await service.update({ memoryEnabled: false });
  assert.equal((await service.get()).memoryEnabled, false);
  // Locked still ignores a patch.
  await service.update({ computerUseEnabled: true });
  assert.equal((await service.get()).computerUseEnabled, false);
});
