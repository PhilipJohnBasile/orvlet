// A damaged settings value or file must never replace the user's other settings with defaults.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSettingService } from "../src/setting/settingService.js";

async function withScratchHome(
  t: test.TestContext,
  stored: string | undefined,
): Promise<{ file: string; dir: string }> {
  const home = await mkdtemp(join(tmpdir(), "orvlet-settings-recovery-"));
  const previous = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previous;
    await rm(home, { recursive: true, force: true });
  });
  const dir = join(home, ".orvlet", "v2");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "setting.json");
  if (stored !== undefined) await writeFile(file, stored);
  return { file, dir };
}

const userSettings = {
  recentProjects: ["/work/alpha", "/work/beta"],
  dataBaseDir: "/Volumes/Data",
  personalization: { aboutYou: "Prefers short answers." },
  shortcutBindings: { "app.newTask": ["Mod+N"] },
  closeToTrayOnWindowsMigrationInitialized: true,
  messageStreamShowReasoningMigrationInitialized: true,
};

test("one wrongly typed value falls back alone and a later update keeps everything else", async (t) => {
  const { file } = await withScratchHome(
    t,
    JSON.stringify({ ...userSettings, computerUseEnabled: "yes", futureBuildSetting: { a: 1 } }),
  );
  const service = createSettingService();
  const read = await service.get();
  assert.equal(read.computerUseEnabled, false);
  assert.deepEqual(read.recentProjects, userSettings.recentProjects);
  assert.equal(read.dataBaseDir, "/Volumes/Data");
  assert.equal(read.personalization?.aboutYou, "Prefers short answers.");
  assert.deepEqual(read.shortcutBindings, userSettings.shortcutBindings);

  await service.update({ memoryEnabled: true });
  const written = JSON.parse(await readFile(file, "utf-8"));
  assert.equal(written.memoryEnabled, true);
  assert.deepEqual(written.recentProjects, userSettings.recentProjects);
  assert.equal(written.dataBaseDir, "/Volumes/Data");
  assert.deepEqual(written.personalization, userSettings.personalization);
  assert.deepEqual(written.shortcutBindings, userSettings.shortcutBindings);
  // The invalid stored value and the unknown key are carried over unchanged.
  assert.equal(written.computerUseEnabled, "yes");
  assert.deepEqual(written.futureBuildSetting, { a: 1 });

  // Setting the field explicitly replaces the invalid value.
  await service.update({ computerUseEnabled: true });
  assert.equal(JSON.parse(await readFile(file, "utf-8")).computerUseEnabled, true);
});

test("every listed field tolerates a bad value on its own", async (t) => {
  await withScratchHome(
    t,
    JSON.stringify({
      ...userSettings,
      computerUseAllowedApps: "Finder",
      appleConnectorsEnabled: 7,
      quickEntryEnabled: "on",
      showInMenuBar: null,
      shortcutBindings: { "app.newTask": ["Mod+N"], broken: "Mod+B" },
      recentProjects: ["/work/alpha", 5],
    }),
  );
  const read = await createSettingService().get();
  assert.deepEqual(read.computerUseAllowedApps, []);
  assert.deepEqual(read.appleConnectorsEnabled, []);
  assert.equal(read.quickEntryEnabled, false);
  assert.equal(read.showInMenuBar, false);
  assert.deepEqual(read.shortcutBindings, { "app.newTask": ["Mod+N"] });
  assert.deepEqual(read.recentProjects, ["/work/alpha"]);
  assert.equal(read.dataBaseDir, "/Volumes/Data");
});

test("an unparseable settings file is copied aside, left in place and never overwritten", async (t) => {
  const damaged = '{"recentProjects": ["/work/alpha"], "dataBaseDir": ';
  const { file, dir } = await withScratchHome(t, damaged);
  const service = createSettingService();
  const read = await service.get();
  assert.deepEqual(read.recentProjects, []);
  assert.equal(await readFile(file, "utf-8"), damaged);
  const copies = (await readdir(dir)).filter((name) => name.startsWith("setting.json.corrupt-"));
  assert.equal(copies.length, 1);
  assert.equal(await readFile(join(dir, copies[0]!), "utf-8"), damaged);

  await assert.rejects(service.update({ memoryEnabled: true }), {
    name: "UnreadableSettingsFileError",
  });
  assert.equal(await readFile(file, "utf-8"), damaged, "the unreadable file is unchanged");

  // Reading again does not pile up copies.
  await service.get();
  assert.equal(
    (await readdir(dir)).filter((name) => name.startsWith("setting.json.corrupt-")).length,
    1,
  );

  // Once the user removes (or fixes) the file, settings save again.
  await rm(file);
  await service.update({ memoryEnabled: true });
  assert.equal(JSON.parse(await readFile(file, "utf-8")).memoryEnabled, true);
});

test("the settings file status reports an unreadable file with its path and the saved copy", async (t) => {
  const { file, dir } = await withScratchHome(t, '{"recentProjects": [');
  const service = createSettingService();
  const status = await service.getSettingsFileStatus!();
  assert.equal(status.unreadable, true);
  assert.equal(status.filePath, file);
  const copies = (await readdir(dir)).filter((name) => name.startsWith("setting.json.corrupt-"));
  assert.equal(copies.length, 1);
  assert.equal(status.backupPath, join(dir, copies[0]!));

  await rm(file);
  assert.deepEqual(await service.getSettingsFileStatus!(), { unreadable: false, filePath: file });
  await writeFile(file, JSON.stringify(userSettings));
  assert.deepEqual(await service.getSettingsFileStatus!(), { unreadable: false, filePath: file });
});

test("a settings file that cannot be read at all is unreadable without a saved copy", async (t) => {
  const { file } = await withScratchHome(t, undefined);
  await mkdir(file);
  const status = await createSettingService().getSettingsFileStatus!();
  assert.equal(status.unreadable, true);
  assert.equal(status.filePath, file);
  assert.equal(status.backupPath, undefined);
  assert.ok(!("backupPath" in status));
});

test("a settings file that is valid JSON but not an object is also refused", async (t) => {
  const { file } = await withScratchHome(t, "[]");
  const service = createSettingService();
  await service.get();
  await assert.rejects(service.update({ memoryEnabled: true }));
  assert.equal(await readFile(file, "utf-8"), "[]");
});

test("the Apple connectors switch is persisted by a settings patch", async (t) => {
  const { file } = await withScratchHome(t, undefined);
  const service = createSettingService();
  await service.update({ appleConnectorsEnabled: ["calendar"] });
  assert.deepEqual(JSON.parse(await readFile(file, "utf-8")).appleConnectorsEnabled, ["calendar"]);
  assert.deepEqual((await service.get()).appleConnectorsEnabled, ["calendar"]);
});

// Row 900: the read-only-apps list round-trips through the settings file like the allowed list.
test("the Computer Use read-only-apps list is persisted by a settings patch", async (t) => {
  const { file } = await withScratchHome(t, JSON.stringify(userSettings));
  const service = createSettingService();
  assert.deepEqual((await service.get()).computerUseReadOnlyApps, [], "an older file defaults to empty");
  await service.update({ computerUseReadOnlyApps: ["TextEdit", "com.apple.Notes"] });
  const written = JSON.parse(await readFile(file, "utf-8"));
  assert.deepEqual(written.computerUseReadOnlyApps, ["TextEdit", "com.apple.Notes"]);
  assert.deepEqual(written.recentProjects, userSettings.recentProjects, "other settings stay");
  assert.deepEqual((await service.get()).computerUseReadOnlyApps, ["TextEdit", "com.apple.Notes"]);
  // An unrelated update must not drop the list.
  await service.update({ memoryEnabled: true });
  assert.deepEqual(JSON.parse(await readFile(file, "utf-8")).computerUseReadOnlyApps, ["TextEdit", "com.apple.Notes"]);
  assert.deepEqual((await service.get()).computerUseReadOnlyApps, ["TextEdit", "com.apple.Notes"]);
});

test("a wrongly typed read-only-apps value falls back alone", async (t) => {
  await withScratchHome(t, JSON.stringify({ ...userSettings, computerUseReadOnlyApps: "TextEdit" }));
  const read = await createSettingService().get();
  assert.deepEqual(read.computerUseReadOnlyApps, []);
  assert.deepEqual(read.recentProjects, userSettings.recentProjects);
});

test("an existing profile without the auto-continue key keeps its prior on behavior", async (t) => {
  const { file } = await withScratchHome(t, JSON.stringify(userSettings));
  const service = createSettingService();
  assert.equal((await service.get()).askUserQuestionAutoResolutionEnabled, true);
  assert.equal(JSON.parse(await readFile(file, "utf-8")).askUserQuestionAutoResolutionEnabled, true);
});

test("new profiles default auto-continue on and stored choices keep their value", async (t) => {
  // Row 1622 (owner decision 2026-10-20): the unset default is on.
  await withScratchHome(t, undefined);
  assert.equal((await createSettingService().get()).askUserQuestionAutoResolutionEnabled, true);
  // An explicit off is kept, including across an unrelated update.
  const off = await withScratchHome(
    t,
    JSON.stringify({ ...userSettings, askUserQuestionAutoResolutionEnabled: false }),
  );
  const offService = createSettingService();
  assert.equal((await offService.get()).askUserQuestionAutoResolutionEnabled, false);
  await offService.update({ memoryEnabled: true });
  assert.equal(JSON.parse(await readFile(off.file, "utf-8")).askUserQuestionAutoResolutionEnabled, false);
  // An explicit on is kept too.
  const on = await withScratchHome(
    t,
    JSON.stringify({ ...userSettings, askUserQuestionAutoResolutionEnabled: true }),
  );
  const onService = createSettingService();
  assert.equal((await onService.get()).askUserQuestionAutoResolutionEnabled, true);
  await onService.update({ memoryEnabled: true });
  assert.equal(JSON.parse(await readFile(on.file, "utf-8")).askUserQuestionAutoResolutionEnabled, true);
});

// Settings written by the retired Windows build (specs/standalone-desktop.md, "Platform support").
test("settings from the retired Windows build load, keep WSL workspaces and carry retired keys over", async (t) => {
  const wslEntry = {
    kind: "remote",
    workspacePath: "/home/me/project",
    workspaceIdentity: "remote:wsl:Ubuntu:me:/home/me/project",
    target: { kind: "wsl", distro: "Ubuntu", user: "me" },
    lastOpenedAt: 1_700_000_000_000,
    lastConnectionStatus: "connected",
  };
  const legacyWslEntry = {
    kind: "remote",
    workspacePath: "/root/app",
    workspaceIdentity: "remote:wsl:Debian:/root/app",
    target: { kind: "wsl", distro: "Debian" },
    lastOpenedAt: 1_700_000_000_001,
    lastConnectionStatus: "failed",
    lastConnectionError: "wsl.exe exited",
  };
  const retired = {
    closeToTrayOnWindows: false,
    closeToTrayOnWindowsMigrationInitialized: true,
    integratedTerminalShell: {
      mode: "shell",
      dialect: "git-bash",
      id: "git-bash:C:\\Program Files\\Git\\bin\\bash.exe",
      label: "Git Bash",
      path: "C:\\Program Files\\Git\\bin\\bash.exe",
    },
  };
  const { file } = await withScratchHome(
    t,
    JSON.stringify({
      ...userSettings,
      ...retired,
      lastWorkspaceSession: [{ kind: "local", workspacePath: "/work/alpha" }, wslEntry, legacyWslEntry],
    }),
  );
  const service = createSettingService();
  const read = await service.get();
  assert.deepEqual(read.recentProjects, userSettings.recentProjects);
  assert.equal(read.dataBaseDir, "/Volumes/Data");
  assert.deepEqual(read.shortcutBindings, userSettings.shortcutBindings);
  assert.equal(read.personalization?.aboutYou, "Prefers short answers.");
  const sessions = read.lastWorkspaceSession ?? [];
  assert.equal(sessions.length, 3);
  assert.deepEqual(
    sessions.map((entry) => (entry.kind === "remote" ? entry.workspaceIdentity : entry.workspacePath)),
    ["/work/alpha", wslEntry.workspaceIdentity, legacyWslEntry.workspaceIdentity],
  );
  assert.equal(sessions[1]?.kind === "remote" ? sessions[1].target.kind : undefined, "wsl");
  // Retired keys are not part of the current settings shape.
  assert.equal(Object.hasOwn(read, "closeToTrayOnWindows"), false);
  assert.equal(Object.hasOwn(read, "integratedTerminalShell"), false);

  await service.update({ memoryEnabled: true });
  const written = JSON.parse(await readFile(file, "utf-8"));
  assert.equal(written.memoryEnabled, true);
  assert.deepEqual(written.recentProjects, userSettings.recentProjects);
  assert.deepEqual(written.personalization, userSettings.personalization);
  // The WSL workspaces and their identities are written back unchanged, not rewritten or dropped.
  assert.deepEqual(written.lastWorkspaceSession[1], wslEntry);
  assert.deepEqual(written.lastWorkspaceSession[2], legacyWslEntry);
  // Retired Windows keys are carried over unchanged like any unknown key.
  assert.equal(written.closeToTrayOnWindows, false);
  assert.equal(written.closeToTrayOnWindowsMigrationInitialized, true);
  assert.deepEqual(written.integratedTerminalShell, retired.integratedTerminalShell);
});

test("a retired cmd shell selection and a Windows-only patch key never fail a settings write", async (t) => {
  const cmdSelection = {
    mode: "shell",
    dialect: "cmd",
    id: "cmd",
    label: "Command Prompt",
    path: "C:\\Windows\\System32\\cmd.exe",
  };
  const { file } = await withScratchHome(
    t,
    JSON.stringify({ ...userSettings, integratedTerminalShell: cmdSelection }),
  );
  const service = createSettingService();
  await service.get();
  // An older renderer may still send the retired keys; they are ignored, not rejected.
  await service.update({
    memoryEnabled: true,
    ...({ closeToTrayOnWindows: true, integratedTerminalShell: { mode: "auto" } } as object),
  });
  const written = JSON.parse(await readFile(file, "utf-8"));
  assert.equal(written.memoryEnabled, true);
  assert.deepEqual(written.integratedTerminalShell, cmdSelection);
  assert.deepEqual(written.recentProjects, userSettings.recentProjects);
});
