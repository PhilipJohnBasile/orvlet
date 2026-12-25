// Run with: node --import tsx --test packages/services/test/terminalShellProfiles.row2486.test.ts
// Row 2486: named shell profiles (shell, arguments, environment) picked per terminal tab. Real shells in node-pty.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { findTerminalShellProfile, terminalShellProfilesSettingSchema } from "@orvlet/shared/terminal-shell-profiles";
import { createTerminalService } from "../src/terminal/terminalService.js";
import type { ISettingService } from "../src/setting/setting.js";

const SCRATCH = mkdtempSync(join(tmpdir(), "orvlet-terminal-profiles-"));
process.env.HOME = SCRATCH;
process.env.ENV = "";
process.env.PS1 = "default-prompt$ ";
process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
process.env.SHELL = "/bin/sh";
after(() => rmSync(SCRATCH, { recursive: true, force: true }));

const PROFILES = [
  { id: "marked", name: "Marked sh", shell: "/bin/sh", args: ["-c", "echo PROFILE-$MARK-$((6*7)); exec cat"], env: { MARK: "alpha" } },
  { id: "missing", name: "Gone", shell: "/no/such/shell", args: [], env: {} },
];
const settings = { get: async () => ({ terminalShellProfiles: PROFILES }) } as unknown as ISettingService;

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

test("a profile starts its own shell with its arguments and environment, and names the tab", async () => {
  const service = createTerminalService({ settingService: settings });
  const created = await service.create({ cols: 80, rows: 24, cwd: SCRATCH, shellProfileId: "marked" });
  try {
    assert.equal(created.shell, "Marked sh");
    let output = "";
    const subscription = service.onDynamicData(created.id)((data) => (output += data));
    await waitFor(() => output.includes("PROFILE-alpha-42"), "the profile's output");
    subscription.dispose();
  } finally {
    await service.dispose({ id: created.id });
    service.disposeAll();
  }
});

test("without a profile the default shell starts; an unknown or unusable profile is an error, never a silent default", async () => {
  const service = createTerminalService({ settingService: settings });
  try {
    const plain = await service.create({ cols: 80, rows: 24, cwd: SCRATCH });
    let output = "";
    const subscription = service.onDynamicData(plain.id)((data) => (output += data));
    await waitFor(() => output.includes("default-prompt$"), "the default shell prompt");
    subscription.dispose();
    await service.dispose({ id: plain.id });
    await assert.rejects(service.create({ cols: 80, rows: 24, cwd: SCRATCH, shellProfileId: "nope" }), /no longer exists/u);
    await assert.rejects(service.create({ cols: 80, rows: 24, cwd: SCRATCH, shellProfileId: "missing" }), /was not found or cannot run/u);
  } finally {
    service.disposeAll();
  }
});

test("the settings schema keeps good profiles, drops bad entries and repeated ids, and refuses code-loading variables", () => {
  const parsed = terminalShellProfilesSettingSchema.parse([
    { id: "a", name: "A", shell: "/bin/zsh", args: ["-l"], env: { FOO: "1" } },
    { id: "a", name: "Repeat", shell: "/bin/bash" },
    { id: "b", name: "Relative", shell: "zsh" },
    { id: "c", name: "Injected", shell: "/bin/zsh", env: { DYLD_INSERT_LIBRARIES: "/x" } },
    { id: "d", name: "Opts", shell: "/bin/zsh", env: { NODE_OPTIONS: "--require x" } },
    "junk",
  ]);
  assert.deepEqual(parsed?.map((profile) => profile.id), ["a"]);
  assert.equal(findTerminalShellProfile(parsed, "a")?.args[0], "-l");
  assert.equal(findTerminalShellProfile(parsed, "zzz"), undefined);
  assert.equal(findTerminalShellProfile(parsed, undefined), undefined);
  assert.equal(terminalShellProfilesSettingSchema.parse("not a list"), undefined);
});
