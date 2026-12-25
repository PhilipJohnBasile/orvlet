// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/vmIsolationSetting.row736.test.ts
// specs/isolated-vm-workspace-v153-row-736.md, "Configuration and launch": VM isolation is an explicit
// per-project choice stored in the project's policy, available only with configured resources, a
// sandboxed mode and network off or on; a version-1 file without the fields keeps its meaning.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { parseCommandSandboxSettingsText } from "@orvlet/shared/command-sandbox";
import { createCommandSandboxSettingsAccess } from "../../services/src/system/commandSandboxSettings.js";
import { vmIsolationUnavailableReason } from "../src/settings/VmIsolationRow.js";

const resources = { runnerPath: "/opt/vm/orvlet-isolated-vm", kernelPath: "/opt/vm/Image", initialRamdiskPath: "/opt/vm/initramfs.cpio.gz" };

test("the switch is offered only on macOS with resources, a sandboxed mode and network off or on", () => {
  const policy = { mode: "workspace-write", network: "off", autoApprove: false } as const;
  assert.equal(vmIsolationUnavailableReason({ policy, platform: "darwin", resourcesConfigured: true }), undefined);
  assert.match(vmIsolationUnavailableReason({ policy, platform: "darwin", resourcesConfigured: true, remote: true }) ?? "", /local projects/u);
  assert.match(vmIsolationUnavailableReason({ policy, platform: "linux", resourcesConfigured: true }) ?? "", /macOS/u);
  assert.match(vmIsolationUnavailableReason({ policy, platform: "darwin", resourcesConfigured: false }) ?? "", /Configure a VM runner/u);
  assert.match(
    vmIsolationUnavailableReason({ policy: { ...policy, mode: "full-access" }, platform: "darwin", resourcesConfigured: true }) ?? "",
    /Read only or Workspace write/u,
  );
  assert.match(
    vmIsolationUnavailableReason({ policy: { ...policy, network: "allowlist" }, platform: "darwin", resourcesConfigured: true }) ?? "",
    /allowlist/u,
  );
});

test("settings: the resources and the project choice parse, and a file without them is unchanged", () => {
  const parsed = parseCommandSandboxSettingsText(
    JSON.stringify({ version: 1, isolatedVm: resources, projects: { "/p": { mode: "read-only", network: "off", isolation: "vm" } } }),
  );
  assert.equal(parsed.ok, true);
  if (parsed.ok) {
    assert.deepEqual(parsed.settings.isolatedVm, resources);
    assert.equal(parsed.settings.projects?.["/p"]?.isolation, "vm");
  }
  const legacy = parseCommandSandboxSettingsText(JSON.stringify({ version: 1, projects: { "/p": { mode: "read-only" } } }));
  assert.equal(legacy.ok, true);
  if (legacy.ok) assert.equal(legacy.settings.projects?.["/p"]?.isolation, undefined);
  assert.equal(parseCommandSandboxSettingsText(JSON.stringify({ version: 1, isolatedVm: { ...resources, kernelPath: "Image" } })).ok, false);
  assert.equal(
    parseCommandSandboxSettingsText(JSON.stringify({ version: 1, projects: { "/p": { mode: "read-only", isolation: "container" } } })).ok,
    false,
  );
});

test("saving the project's VM choice keeps the resources and other user data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-vm-setting-"));
  try {
    const settingsPath = join(dir, "command-sandbox.json");
    await writeFile(settingsPath, JSON.stringify({ version: 1, isolatedVm: resources, privateStateGuard: "on" }));
    const access = createCommandSandboxSettingsAccess({ settingsPath, platform: "darwin" });
    const view = await access.set({
      scope: "project",
      workspacePath: "/Users/me/project",
      policy: { mode: "workspace-write", network: "off", autoApprove: false, isolation: "vm" },
    });
    assert.equal(view.effective.policy.isolation, "vm");
    const stored = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.deepEqual(stored.isolatedVm, resources);
    assert.equal(stored.privateStateGuard, "on");
    assert.equal(stored.projects["/Users/me/project"].isolation, "vm");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
