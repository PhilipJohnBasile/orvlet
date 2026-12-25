// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unit and integration tests for interactive shell validation, detection, fallback, and settings
// persistence (specs/terminal-runtime-upgrades.md).
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  TERMINAL_SHELL_DEFAULT,
  terminalShellPreferenceSchema,
  validateTerminalShellPath,
} from "@orvlet/shared/terminal-shell-preference";
import {
  detectInstalledShells,
  isExecutableShellFile,
  resolveInteractiveShell,
  validateCustomShellExecutable,
  type ShellFsOps,
} from "../src/terminal/interactiveShellResolver.js";
import { createTerminalService } from "../src/terminal/terminalService.js";
import { createSettingService } from "../src/setting/settingService.js";
import type { ISettingService } from "../src/setting/setting.js";

function fakeFs(executables: ReadonlySet<string>): ShellFsOps {
  return {
    async isExecutableFile(filePath: string): Promise<boolean> {
      return executables.has(filePath);
    },
  };
}

test("validateTerminalShellPath accepts clean absolute paths and refuses injection or argument smuggling", () => {
  for (const valid of [
    "/bin/zsh",
    "/bin/bash",
    "/opt/homebrew/bin/fish",
    "/opt/homebrew/bin/nu",
    "/usr/local/bin/custom_shell-2.1",
  ]) {
    const result = validateTerminalShellPath(valid);
    assert.deepEqual(result, { ok: true, path: valid }, valid);
    assert.equal(terminalShellPreferenceSchema.safeParse(valid).success, true);
  }
  assert.equal(terminalShellPreferenceSchema.safeParse(TERMINAL_SHELL_DEFAULT).success, true);

  for (const invalid of [
    "",
    "   ",
    "zsh",
    "./fish",
    "/bin/zsh/",
    "/bin/../bin/sh",
    "/bin/zsh -c id",
    "/bin/bash --noprofile",
    "/bin/sh;whoami",
    "/bin/sh|cat",
    "/bin/sh&id",
    "/bin/sh$(id)",
    "/bin/sh`id`",
    "/bin/sh>out",
    "/bin/sh'quoted'",
    '/bin/sh"quoted"',
    "/bin/zsh\0extra",
    "/bin/zsh\nid",
  ]) {
    const result = validateTerminalShellPath(invalid);
    assert.equal(result.ok, false, `expected rejection for ${JSON.stringify(invalid)}`);
    assert.equal(terminalShellPreferenceSchema.safeParse(invalid).success, false);
  }
});

test("isExecutableShellFile accepts executable files and symlinks, and rejects directories or non-executable files", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-shell-check-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const execFile = join(dir, "mock-fish");
  const linkFile = join(dir, "fish-link");
  const nonExecFile = join(dir, "readme.txt");
  const subDir = join(dir, "bin-dir");

  await writeFile(execFile, "#!/bin/sh\nexit 0\n");
  await chmod(execFile, 0o755);
  await symlink(execFile, linkFile);
  await writeFile(nonExecFile, "not executable");
  await chmod(nonExecFile, 0o644);
  await mkdir(subDir, { mode: 0o755 });

  assert.equal(await isExecutableShellFile(execFile), true);
  assert.equal(await isExecutableShellFile(linkFile), true);
  assert.equal(await isExecutableShellFile(nonExecFile), false);
  assert.equal(await isExecutableShellFile(subDir), false);
  assert.equal(await isExecutableShellFile(join(dir, "does-not-exist")), false);

  assert.deepEqual(await validateCustomShellExecutable(linkFile), { ok: true, path: linkFile });
  const dirCheck = await validateCustomShellExecutable(subDir);
  assert.equal(dirCheck.ok, false);
});

test("detectInstalledShells returns detected installed shells with labels and system-default marker", async () => {
  const fsOps = fakeFs(
    new Set(["/bin/zsh", "/bin/bash", "/opt/homebrew/bin/fish", "/opt/homebrew/bin/nu"]),
  );
  const result = await detectInstalledShells({
    env: { SHELL: "/opt/homebrew/bin/fish" },
    fsOps,
  });

  assert.equal(result.defaultShell, "/opt/homebrew/bin/fish");
  assert.deepEqual(
    result.shells.map((shell) => ({ path: shell.path, label: shell.label, isSystemDefault: shell.isSystemDefault })),
    [
      { path: "/opt/homebrew/bin/fish", label: "Fish", isSystemDefault: true },
      { path: "/bin/zsh", label: "Zsh", isSystemDefault: false },
      { path: "/bin/bash", label: "Bash", isSystemDefault: false },
      { path: "/opt/homebrew/bin/nu", label: "Nushell", isSystemDefault: false },
    ],
  );
});

test("resolveInteractiveShell honors valid configured shells and falls back cleanly with warnings", async () => {
  const fsOps = fakeFs(new Set(["/bin/zsh", "/bin/bash", "/opt/homebrew/bin/nu"]));
  const env = { SHELL: "/bin/zsh" };

  assert.deepEqual(await resolveInteractiveShell({ preference: undefined, env, fsOps }), {
    shell: "/bin/zsh",
    source: "default",
  });
  assert.deepEqual(await resolveInteractiveShell({ preference: "default", env, fsOps }), {
    shell: "/bin/zsh",
    source: "default",
  });
  assert.deepEqual(
    await resolveInteractiveShell({ preference: "/opt/homebrew/bin/nu", env, fsOps }),
    {
      shell: "/opt/homebrew/bin/nu",
      source: "configured",
    },
  );

  const missing = await resolveInteractiveShell({
    preference: "/opt/homebrew/bin/fish",
    env,
    fsOps,
  });
  assert.equal(missing.shell, "/bin/zsh");
  assert.equal(missing.source, "fallback");
  assert.equal(missing.requestedShell, "/opt/homebrew/bin/fish");
  assert.match(missing.warning ?? "", /not found or is not executable.*\/bin\/zsh/u);

  const injected = await resolveInteractiveShell({
    preference: "/bin/sh -c whoami",
    env,
    fsOps,
  });
  assert.equal(injected.shell, "/bin/zsh");
  assert.equal(injected.source, "fallback");
  assert.match(injected.warning ?? "", /invalid.*\/bin\/zsh/u);
});

test("terminalService spawns configured shell and falls back with shellNotice when saved shell is missing", async (t) => {
  let configuredPreference: string | undefined = "/bin/sh";
  const settingService: ISettingService = {
    get: async () =>
      ({
        terminalShellPreference: configuredPreference,
        terminalInheritSystemProfile: false,
        terminalShellIntegration: false,
        terminalKeepRunningAfterQuit: false,
        terminalReplayAfterRestart: false,
      }) as never,
    update: async () => undefined,
    updateDataBaseDir: async () => undefined,
    ensureDefaultProject: async () => ({ path: tmpdir(), created: false }),
    getManagedSettings: async () => ({}),
    getManagedPolicyFilePath: () => undefined,
  };

  const service = createTerminalService({ settingService });
  t.after(() => service.disposeAll());

  const available = await service.listAvailableShells!();
  assert.ok(available.shells.length > 0);
  assert.equal((await service.validateShellPath!({ path: "/bin/sh" })).ok, true);
  assert.equal((await service.validateShellPath!({ path: "/bin/sh -c id" })).ok, false);

  const created = await service.create({ cols: 80, rows: 24, cwd: tmpdir() });
  assert.equal(created.shell, "/bin/sh");
  assert.equal(created.shellNotice, undefined);
  await service.dispose({ id: created.id });

  configuredPreference = "/nonexistent/orvlet-missing-shell";
  const fallback = await service.create({ cols: 80, rows: 24, cwd: tmpdir() });
  assert.notEqual(fallback.shell, configuredPreference);
  assert.match(fallback.shellNotice ?? "", /\/nonexistent\/orvlet-missing-shell/u);
  await service.dispose({ id: fallback.id });
});

test("settingService persists terminalShellPreference and confirmCloseRunningTerminal and recovers invalid stored values", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-terminal-settings-"));
  const previousHome = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  t.after(async () => {
    if (previousHome === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previousHome;
    await rm(home, { recursive: true, force: true });
  });

  const service = createSettingService();
  await service.update({
    terminalShellPreference: "/bin/bash",
    confirmCloseRunningTerminal: false,
  });
  let current = await service.get();
  assert.equal(current.terminalShellPreference, "/bin/bash");
  assert.equal(current.confirmCloseRunningTerminal, false);

  // Empty string normalizes back to "default".
  await service.update({ terminalShellPreference: "   ", confirmCloseRunningTerminal: true });
  current = await service.get();
  assert.equal(current.terminalShellPreference, "default");
  assert.equal(current.confirmCloseRunningTerminal, true);

  // Injection string is rejected by patch validation.
  await assert.rejects(service.update({ terminalShellPreference: "/bin/sh -c id" }));
});
