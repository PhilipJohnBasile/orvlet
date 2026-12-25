import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSystemService } from "../src/system/systemService.js";

test("command sandbox settings: default and project policies are written atomically and read back", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-sandbox-settings-"));
  try {
    const settingsPath = join(base, "cli", "command-sandbox.json");
    const service = createSystemService({ platform: "darwin", commandSandboxSettingsPath: settingsPath });
    const initial = await service.getCommandSandboxSettings!({ workspacePath: "/work/a" });
    assert.equal(initial.effective.source, "builtin");
    assert.equal(initial.effective.policy.mode, "full-access");
    assert.equal(initial.filePath, settingsPath);

    await service.setCommandSandboxSettings!({
      scope: "default",
      policy: { mode: "read-only", network: "off", autoApprove: false },
    });
    const project = await service.setCommandSandboxSettings!({
      scope: "project",
      workspacePath: "/work/a",
      policy: { mode: "workspace-write", network: "on", autoApprove: true },
    });
    assert.equal(project.effective.source, "project");
    assert.equal(project.effective.policy.autoApprove, true);
    const stored = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.deepEqual(stored, {
      version: 1,
      default: { mode: "read-only", network: "off", autoApprove: false },
      projects: { "/work/a": { mode: "workspace-write", network: "on", autoApprove: true } },
    });

    const remote = await service.getCommandSandboxSettings!({
      workspacePath: "/work/a",
      workspaceIdentity: "ssh://host/work/a",
    });
    assert.equal(remote.effective.source, "default", "a remote identity does not match a local path key");

    const reset = await service.setCommandSandboxSettings!({
      scope: "project",
      workspacePath: "/work/a",
      policy: null,
    });
    assert.equal(reset.effective.source, "default");
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("command sandbox settings: an invalid file is reported and never overwritten", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-sandbox-settings-"));
  try {
    const settingsPath = join(base, "command-sandbox.json");
    await writeFile(settingsPath, "{ broken");
    const service = createSystemService({ platform: "darwin", commandSandboxSettingsPath: settingsPath });
    const view = await service.getCommandSandboxSettings!({});
    assert.match(view.error ?? "", /not valid JSON/u);
    assert.equal(view.effective.policy.mode, "full-access");
    await assert.rejects(
      service.setCommandSandboxSettings!({
        scope: "default",
        policy: { mode: "read-only", network: "off", autoApprove: false },
      }),
      /Fix or remove/u,
    );
    assert.equal(await readFile(settingsPath, "utf8"), "{ broken");
    await assert.rejects(
      service.setCommandSandboxSettings!({ scope: "default", policy: { mode: "all" } as never }),
    );
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
