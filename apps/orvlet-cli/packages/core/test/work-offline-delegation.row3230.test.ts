// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/work-offline-delegation.row3230.test.ts
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOfflineModeState, installNodeOfflineGuard } from "@orvlet/shared/offline-guard";
import { workOfflineDelegationRefusal } from "../src/tool/executor/restricted-profile-permission.ts";

test("Work offline refuses only the delegation tool, before any prompt", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-deleg-"));
  const settings = join(home, "setting.json");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(settings, JSON.stringify({ offlineMode: true }));
  const state = installNodeOfflineGuard({ state: createOfflineModeState({ settingsFile: settings, env: {} }), processLabel: "agent" });
  await state.ready;
  assert.match(workOfflineDelegationRefusal("app_delegate_task") ?? "", /Work offline is on/u);
  assert.equal(workOfflineDelegationRefusal("Bash"), null);
});
