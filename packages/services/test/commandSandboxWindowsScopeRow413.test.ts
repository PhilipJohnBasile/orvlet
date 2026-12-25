import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSystemService } from "../src/system/systemService.js";

test("row 413: Windows has no command sandbox enforcement and no automatic approval", async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-sandbox-row-413-"));
  try {
    const service = createSystemService({
      env: { PATH: "", HOME: base },
      platform: "win32",
      commandSandboxSettingsPath: join(base, "command-sandbox.json"),
    });
    const view = await service.getCommandSandboxSettings!({ workspacePath: "C:\\work\\project" });

    assert.equal(view.platform, "win32");
    assert.equal(view.enforcement, "none");
    assert.equal(view.effective.policy.mode, "full-access");
    assert.equal(view.effective.policy.autoApprove, false);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
