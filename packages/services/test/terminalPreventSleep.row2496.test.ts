// Run with: node --import tsx --test packages/services/test/terminalPreventSleep.row2496.test.ts
// Row 2496: a tab of a prevent-sleep profile holds keep-awake while its real shell runs and releases it when the shell ends.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { terminalShellProfilesSettingSchema } from "@orvlet/shared/terminal-shell-profiles";
import { createTerminalService } from "../src/terminal/terminalService.js";
import type { ISettingService } from "../src/setting/setting.js";

const SCRATCH = mkdtempSync(join(tmpdir(), "orvlet-terminal-awake-"));
process.env.HOME = SCRATCH;
process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
process.env.SHELL = "/bin/sh";
after(() => rmSync(SCRATCH, { recursive: true, force: true }));

const PROFILES = [
  { id: "awake", name: "Awake", shell: "/bin/sh", args: ["-c", "echo up; exec sleep 30"], env: {}, preventSleep: true },
  { id: "plain", name: "Plain", shell: "/bin/sh", args: ["-c", "exec sleep 30"], env: {} },
];
const settings = { get: async () => ({ terminalShellProfiles: PROFILES }) } as unknown as ISettingService;

async function waitFor(predicate: () => boolean, label: string): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test("a prevent-sleep tab holds keep-awake until its shell is closed; a plain profile never does", async () => {
  const calls: Array<[string, boolean]> = [];
  const service = createTerminalService({ settingService: settings, keepAwake: (id, active) => calls.push([id, active]) });
  try {
    const plain = await service.create({ cols: 80, rows: 24, cwd: SCRATCH, shellProfileId: "plain" });
    assert.deepEqual(calls, [], "a profile without preventSleep holds nothing");
    await service.dispose({ id: plain.id });
    const awake = await service.create({ cols: 80, rows: 24, cwd: SCRATCH, shellProfileId: "awake" });
    assert.deepEqual(calls, [[`terminal-${awake.id}`, true]]);
    await service.dispose({ id: awake.id });
    await waitFor(() => calls.some(([, active]) => !active), "the release");
    assert.deepEqual(calls.at(-1), [`terminal-${awake.id}`, false]);
    assert.equal(calls.filter(([, active]) => !active).length, 1, "released exactly once");
  } finally {
    service.disposeAll();
  }
});

test("the flag survives the settings schema and defaults to off", () => {
  const parsed = terminalShellProfilesSettingSchema.parse(PROFILES);
  assert.equal(parsed?.[0]?.preventSleep, true);
  assert.equal(parsed?.[1]?.preventSleep, undefined);
});
