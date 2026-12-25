// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/privateStateGuardSetting.test.ts
// specs/command-sandbox.md, "Private-state guard in Full access": the per-project opt-out is stored
// by the Host as its own field (the project's sandbox policy is never copied), needs a confirmation
// that names what breaks under the guard and says the command-line check still applies, and is
// mounted for the project in Settings → Command sandbox.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createCommandSandboxSettingsAccess } from "../../services/src/system/commandSandboxSettings.js";
import { PRIVATE_STATE_GUARD_OFF_CONFIRMATION } from "../src/settings/PrivateStateGuardRow.js";

test("turning the guard off stores only the opt-out, and turning it on removes it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-guard-setting-"));
  try {
    const settingsPath = join(dir, "command-sandbox.json");
    const access = createCommandSandboxSettingsAccess({ settingsPath, platform: "darwin" });
    const before = await access.get({ workspacePath: "/Users/me/project" });
    assert.equal(before.privateStateGuard, true, "on by default");
    const off = await access.set({ scope: "privateStateGuard", workspacePath: "/Users/me/project", optOut: true });
    assert.equal(off.privateStateGuard, false);
    const stored = JSON.parse(await readFile(settingsPath, "utf8"));
    assert.deepEqual(stored.privateStateGuardOptOuts, { "/Users/me/project": true });
    assert.equal(stored.projects, undefined, "no project policy was created");
    const on = await access.set({ scope: "privateStateGuard", workspacePath: "/Users/me/project", optOut: false });
    assert.equal(on.privateStateGuard, true);
    assert.equal(JSON.parse(await readFile(settingsPath, "utf8")).privateStateGuardOptOuts, undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the confirmation names what breaks and that the command-line check still applies", () => {
  for (const phrase of ["swift build without --disable-sandbox", "xcodebuild", "Electron or Chromium test runners", "command-line check still refuses"])
    assert.ok(PRIVATE_STATE_GUARD_OFF_CONFIRMATION.includes(phrase), phrase);
});

test("the switch is mounted for the project and saves only the opt-out", async () => {
  const section = await readFile(new URL("../src/settings/CommandSandboxSection.tsx", import.meta.url), "utf8");
  assert.match(section, /<PrivateStateGuardRow[\s\S]*?saveProjectPrivateStateGuardOptOut\(optOut\)/u);
});
