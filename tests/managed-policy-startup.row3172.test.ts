// Run with: pnpm exec tsx --test tests/managed-policy-startup.row3172.test.ts
// Row 3172 (specs/managed-policy.md, "Startup"): a policy Orvlet cannot enforce stops startup and names the
// file; a usable one is recorded as loaded so `orvlet policy show` can compare.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { enforceManagedPolicyAtStartup } from "../packages/desktop/src/main/managedPolicyStartup.ts";
import { inspectManagedPolicy, readLoadedManagedPolicy } from "../packages/shared/src/managed-policy-report-node.ts";

async function setup(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-startup-policy-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = {
    HOME: dir,
    ORVLET_MANAGED_PREFERENCES_DIR: join(dir, "prefs"),
    ORVLET_MANAGED_POLICY_FILE: join(dir, "managed-settings.json"),
    ORVLET_MANAGED_REQUIREMENTS_FILE: join(dir, "managed-requirements.json"),
  } as NodeJS.ProcessEnv;
  const calls = { stderr: "", shown: "", exits: [] as number[] };
  const deps = {
    env,
    writeStderr: (text: string) => { calls.stderr += text; },
    showRefusal: (message: string) => { calls.shown = message; },
    exit: (code: number) => { calls.exits.push(code); },
  };
  return { dir, env, calls, deps };
}

test("no policy and a valid policy start; the valid one is recorded as loaded", async (t) => {
  const { dir, env, calls, deps } = await setup(t);
  assert.equal(await enforceManagedPolicyAtStartup(deps), true);
  await writeFile(join(dir, "managed-requirements.json"), JSON.stringify({ version: 1, allowedPermissionModes: ["build"] }));
  assert.equal(await enforceManagedPolicyAtStartup(deps), true);
  assert.deepEqual(calls.exits, []);
  const report = await inspectManagedPolicy({ env });
  assert.equal((await readLoadedManagedPolicy(dir))?.fingerprint, report.sources.fingerprint);
});

test("an invalid requirements file stops startup and names the file", async (t) => {
  const { dir, calls, deps } = await setup(t);
  const file = join(dir, "managed-requirements.json");
  await writeFile(file, JSON.stringify({ version: 1, allowedPermissionModes: ["nonsense"] }));
  assert.equal(await enforceManagedPolicyAtStartup(deps), false);
  assert.deepEqual(calls.exits, [1]);
  assert.ok(calls.stderr.includes(file), calls.stderr);
  assert.ok(calls.shown.includes("cannot start"), calls.shown);
});

test("a settings file with an invalid value stops startup; an unknown key alone does not", async (t) => {
  const { dir, calls, deps } = await setup(t);
  const file = join(dir, "managed-settings.json");
  await writeFile(file, JSON.stringify({ memoryEnabled: "yes" }));
  assert.equal(await enforceManagedPolicyAtStartup(deps), false);
  assert.ok(calls.stderr.includes(file));
  calls.exits.length = 0;
  await writeFile(file, JSON.stringify({ notARealSetting: 1 }));
  assert.equal(await enforceManagedPolicyAtStartup(deps), true, "unknown keys are ignored as before");
  assert.deepEqual(calls.exits, []);
});
