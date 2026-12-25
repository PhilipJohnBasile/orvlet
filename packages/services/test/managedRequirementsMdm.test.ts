// specs/managed-policy.md: the managed requirements file loader and the Host's command sandbox
// settings access under requirements (real files in a temporary folder).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  FAIL_CLOSED_MANAGED_REQUIREMENTS,
  MANAGED_REQUIREMENTS_FILE_ENV,
} from "@orvlet/shared/managed-requirements";
import { loadManagedRequirements } from "@orvlet/shared/managed-requirements-node";
import { createCommandSandboxSettingsAccess } from "../src/system/commandSandboxSettings.js";

async function withDir(run: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-managed-req-"));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("a missing requirements file restricts nothing", async () => {
  await withDir(async (dir) => {
    const state = await loadManagedRequirements({
      env: { [MANAGED_REQUIREMENTS_FILE_ENV]: join(dir, "absent.json") },
    });
    assert.equal(state.requirements, null);
    assert.equal(state.error, undefined);
  });
});

test("a valid requirements file is read; an invalid one fails closed with its error", async () => {
  await withDir(async (dir) => {
    const file = join(dir, "managed-requirements.json");
    const env = { [MANAGED_REQUIREMENTS_FILE_ENV]: file };
    await writeFile(file, JSON.stringify({ version: 1, allowedPermissionModes: ["build", "edit"] }));
    const valid = await loadManagedRequirements({ env });
    assert.deepEqual(valid.requirements?.allowedPermissionModes, ["build", "edit"]);
    assert.equal(valid.filePath, file);

    await writeFile(file, JSON.stringify({ version: 1, allowedPermissionModes: ["root"] }));
    const invalid = await loadManagedRequirements({ env });
    assert.deepEqual(invalid.requirements, FAIL_CLOSED_MANAGED_REQUIREMENTS);
    assert.match(invalid.error ?? "", /invalid at allowedPermissionModes/);

    await writeFile(file, "{ not json");
    const garbage = await loadManagedRequirements({ env });
    assert.deepEqual(garbage.requirements, FAIL_CLOSED_MANAGED_REQUIREMENTS);
  });
});

test("the Host refuses saving a disallowed sandbox choice and reports the clamped policy", async () => {
  await withDir(async (dir) => {
    const requirementsFile = join(dir, "managed-requirements.json");
    const settingsPath = join(dir, "command-sandbox.json");
    await writeFile(
      requirementsFile,
      JSON.stringify({
        version: 1,
        allowedSandboxModes: ["read-only", "workspace-write"],
        allowedSandboxNetwork: ["off"],
      }),
    );
    // A file written before the requirements existed: full access, network on.
    await writeFile(
      settingsPath,
      JSON.stringify({ version: 1, default: { mode: "full-access", network: "on", autoApprove: false } }),
    );
    const access = createCommandSandboxSettingsAccess({
      env: { [MANAGED_REQUIREMENTS_FILE_ENV]: requirementsFile },
      platform: "darwin",
      settingsPath,
    });
    const before = await readFile(settingsPath, "utf8");

    await assert.rejects(
      access.set({ scope: "default", policy: { mode: "full-access", network: "off", autoApprove: false } }),
      /administrator doesn't allow the sandbox mode/,
    );
    await assert.rejects(
      access.set({ scope: "default", policy: { mode: "workspace-write", network: "on", autoApprove: false } }),
      /administrator doesn't allow network/,
    );
    await assert.rejects(
      access.set({
        scope: "profile",
        id: "open",
        profile: { name: "Open", mode: "full-access", network: "off", autoApprove: false },
      }),
      /administrator doesn't allow the sandbox mode/,
    );
    assert.equal(await readFile(settingsPath, "utf8"), before);

    const view = await access.get({});
    assert.equal(view.effective.policy.mode, "read-only");
    assert.equal(view.effective.policy.network, "off");
    assert.deepEqual(view.managedRequirements?.allowedSandboxModes, ["read-only", "workspace-write"]);

    const saved = await access.set({
      scope: "default",
      policy: { mode: "workspace-write", network: "off", autoApprove: false },
    });
    assert.equal(saved.effective.policy.mode, "workspace-write");
  });
});
