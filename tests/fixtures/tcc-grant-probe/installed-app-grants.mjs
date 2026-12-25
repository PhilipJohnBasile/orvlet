// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Read-only check that the owner's macOS privacy grants are effective for the installed
// /Applications/Orvlet.app (ledger close 2026-10-17). macOS credits privacy permissions to the
// *responsible* process, so the app is started through the row 328 launcher that disclaims
// responsibility (posix_spawn + POSIX_SPAWN_SETEXEC + responsibility_spawnattrs_setdisclaim); the
// fixture asserts Orvlet's main pid is its own responsible process. Then, from inside the running
// app, it reads:
//   - Electron's systemPreferences (Accessibility trust, screen and microphone media status),
//   - the probe in probe.m, spawned by Orvlet's main process (Accessibility, Screen Recording, Input
//     Monitoring, Microphone, Calendars, Full Disk Access, Automation for Messages and Calendar),
//   - the bundled apple-data helper's `status` command, spawned by Orvlet's main process,
//   - the renderer bridges the Settings screens use (computer use, voice, Apple connectors, Chronicle).
// Nothing here can show a prompt: every call is a preflight or status query, Automation uses
// AEDeterminePermissionToAutomateTarget(ask: false) and the Full Disk Access check reads only the
// 16-byte SQLite header of the Messages database. Disposable home and Electron profile,
// --use-mock-keychain, no model, no network.
//
// Run (macOS, installed app, from the repo root):
//   ORVLET_FIXTURE_OUTPUT=<dir> node --import tsx tests/fixtures/tcc-grant-probe/installed-app-grants.mjs
// ORVLET_GRANT_PROBE_EXECUTABLE overrides /Applications/Orvlet.app/Contents/MacOS/Orvlet.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { desktopAppPath, waitFor } from "../desktop-acceptance-helpers.mjs";

const run = promisify(execFile);
const require = createRequire(join(desktopAppPath, "package.json"));
const { _electron } = require("playwright-core");
const here = dirname(fileURLToPath(import.meta.url));

const output = process.env.ORVLET_FIXTURE_OUTPUT;
assert.ok(output, "ORVLET_FIXTURE_OUTPUT is required");
assert.equal(process.platform, "darwin", "macOS only");
const executable = process.env.ORVLET_GRANT_PROBE_EXECUTABLE || "/Applications/Orvlet.app/Contents/MacOS/Orvlet";
const bundle = join(executable, "../../..");

const LAUNCHER_C = `#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
extern char **environ;
extern int responsibility_spawnattrs_setdisclaim(posix_spawnattr_t *attrs, int disclaim);
int main(int argc, char **argv) {
  const char *target = getenv("ORVLET_DISCLAIM_TARGET");
  if (!target || !*target) { fprintf(stderr, "ORVLET_DISCLAIM_TARGET is required\\n"); return 64; }
  char **args = calloc((size_t)argc + 1, sizeof(char *));
  args[0] = (char *)target;
  for (int i = 1; i < argc; i++) args[i] = argv[i];
  posix_spawnattr_t attrs;
  posix_spawnattr_init(&attrs);
  posix_spawnattr_setflags(&attrs, POSIX_SPAWN_SETEXEC);
  if (responsibility_spawnattrs_setdisclaim(&attrs, 1) != 0) { fprintf(stderr, "disclaim failed\\n"); return 70; }
  pid_t pid;
  int rc = posix_spawn(&pid, target, NULL, &attrs, args, environ);
  fprintf(stderr, "posix_spawn failed: %s\\n", strerror(rc));
  return 71;
}
`;
const RESPONSIBLE_C = `#include <stdio.h>
#include <stdlib.h>
#include <sys/types.h>
extern pid_t responsibility_get_pid_responsible_for_pid(pid_t);
int main(int argc, char **argv) { for (int i = 1; i < argc; i++) printf("%d\\n", responsibility_get_pid_responsible_for_pid(atoi(argv[i]))); return 0; }
`;

const report = { executable, phase: "prepared", passed: false };
let app;
let home;

async function save(phase) {
  report.phase = phase;
  await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`);
}

try {
  const bin = join(output, "bin");
  await mkdir(bin, { recursive: true });
  const sign = await run("codesign", ["-dvv", bundle]).then((r) => r.stderr, (e) => String(e.stderr ?? e));
  const requirement = await run("codesign", ["-d", "-r-", bundle]).then((r) => `${r.stdout}${r.stderr}`, (e) => String(e.stderr ?? e));
  report.app = {
    identifier: /Identifier=(\S+)/u.exec(sign)?.[1],
    team: /TeamIdentifier=(\S+)/u.exec(sign)?.[1],
    authority: /Authority=(.+)/u.exec(sign)?.[1],
    designatedRequirement: /designated => (.+)/u.exec(requirement)?.[1],
    version: (await run("defaults", ["read", join(bundle, "Contents/Info.plist"), "CFBundleShortVersionString"])).stdout.trim(),
  };
  await writeFile(join(bin, "launch.c"), LAUNCHER_C);
  await writeFile(join(bin, "responsible.c"), RESPONSIBLE_C);
  await run("xcrun", ["clang", "-O2", "-o", join(bin, "launch"), join(bin, "launch.c")]);
  await run("xcrun", ["clang", "-O2", "-o", join(bin, "responsible"), join(bin, "responsible.c")]);
  const probe = join(bin, "probe");
  await run("xcrun", ["clang", "-fobjc-arc", "-O2", "-o", probe, join(here, "probe.m"),
    "-framework", "Foundation", "-framework", "ApplicationServices", "-framework", "AVFoundation",
    "-framework", "EventKit", "-framework", "IOKit"]);

  home = await mkdtemp(join(tmpdir(), "orvlet-grant-probe-"));
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, "project"), { recursive: true });
  await writeFile(join(home, ".orvlet/v2/setting.json"), JSON.stringify({
    chromiumHardwareAcceleration: false, computerUseEnabled: false, browserUseChromeEnabled: false,
    companionPetEnabled: false, voiceInputEnabled: false, settingsSyncFirstRunPromptHandled: true,
  }));

  await save("launch");
  app = await _electron.launch({
    executablePath: join(bin, "launch"),
    args: ["--use-mock-keychain"],
    cwd: bundle,
    env: {
      ...process.env,
      HOME: home,
      ORVLET_DISCLAIM_TARGET: executable,
      ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1",
      ORVLET_DESKTOP_HOME_DIR: home,
      ORVLET_DESKTOP_USER_DATA_DIR: join(home, "electron-profile"),
      ORVLET_DESKTOP_SESSION_DATA_DIR: join(home, "electron-session"),
      ORVLET_DESKTOP_APPLICATION_NAME: `Orvlet grant probe ${process.pid}`,
      ORVLET_HOME: join(home, ".orvlet"),
      ORVLET_LOCAL_RUNTIME_DETECTION: "off",
      LANG: "en_US.UTF-8",
      LC_ALL: "en_US.UTF-8",
    },
    timeout: 180_000,
  });
  const mainPid = app.process().pid;
  const responsible = Number((await run(join(bin, "responsible"), [String(mainPid)])).stdout.trim());
  report.responsibility = { mainPid, responsiblePid: responsible, ownResponsible: responsible === mainPid };
  assert.equal(report.responsibility.ownResponsible, true, "Orvlet is its own responsible process");
  report.isPackaged = await app.evaluate(({ app: electronApp }) => electronApp.isPackaged);
  assert.equal(report.isPackaged, true, "the installed packaged app started");

  await save("main-process");
  report.electron = await app.evaluate(({ systemPreferences }) => ({
    accessibilityTrusted: systemPreferences.isTrustedAccessibilityClient(false),
    screen: systemPreferences.getMediaAccessStatus("screen"),
    microphone: systemPreferences.getMediaAccessStatus("microphone"),
  }));
  const spawnFromMain = (file, args, env) => app.evaluate(({ app: _unused }, request) => new Promise((resolve) => {
    const { execFile: exec } = process.getBuiltinModule("node:child_process");
    exec(request.file, request.args, { env: { ...process.env, ...request.env }, timeout: 30_000 }, (error, stdout, stderr) =>
      resolve({ code: error ? (error.code ?? 1) : 0, stdout: String(stdout), stderr: String(stderr).slice(0, 400) }));
  }), { file, args, env });
  const probed = await spawnFromMain(probe, [], { ORVLET_PROBE_REAL_HOME: homedir() });
  report.probeRaw = probed;
  report.probe = JSON.parse(probed.stdout.trim());
  const helper = join(bundle, "Contents/Resources/apple-data/orvlet-apple-data");
  const helperStatus = await spawnFromMain(helper, ["status"], { HOME: homedir() });
  report.appleDataStatusRaw = helperStatus;
  try { report.appleDataStatus = JSON.parse(helperStatus.stdout.trim().split("\n").pop()); } catch {}

  await save("renderer");
  const page = await waitFor(async () => {
    for (const candidate of app.windows()) {
      if (await candidate.evaluate(() => Boolean(window.orvlet?.getComputerUseStatus)).catch(() => false)) return candidate;
    }
    return false;
  }, "main window with the Orvlet bridge", 180_000);
  report.bridges = await page.evaluate(async () => {
    const settle = async (fn) => { try { return await fn(); } catch (error) { return { error: String(error?.message ?? error) }; } };
    return {
      computerUse: await settle(() => window.orvlet.getComputerUseStatus()),
      appshot: await settle(() => window.orvlet.getAppshotStatus()),
      appleConnectors: await settle(() => window.orvlet.getAppleConnectorsStatus()),
      chronicle: await settle(() => window.orvlet.chronicle.getStatus()),
      demonstration: await settle(() => window.orvlet.demonstration.getStatus()),
    };
  });
  await page.screenshot({ path: join(output, "window.png") }).catch(() => {});

  const p = report.probe;
  report.effective = {
    accessibility: p.accessibility === "granted" && report.electron.accessibilityTrusted === true,
    screenRecording: p.screenRecording === "granted",
    inputMonitoring: p.inputMonitoring === "granted",
    microphone: p.microphone === "granted",
    calendars: p.calendars === "full-access",
    fullDiskAccess: p.fullDiskAccess === "granted",
    automationMessages: p.automationMessages,
    automationCalendar: p.automationCalendar,
  };
  report.passed = true;
  await save("done");
  console.log(JSON.stringify({ app: report.app, responsibility: report.responsibility, electron: report.electron, probe: report.probe, effective: report.effective }, null, 2));
} catch (error) {
  report.failure = error instanceof Error ? `${error.message}\n${error.stack}` : String(error);
  await save("failed").catch(() => {});
  console.error(report.failure);
  process.exitCode = 1;
} finally {
  if (app) {
    const child = app.process();
    void app.evaluate(({ app: electronApp }) => electronApp.quit()).catch(() => {});
    await waitFor(() => child.exitCode !== null || child.signalCode !== null, "Electron exit", 30_000).catch(() => {
      try { process.kill(child.pid, "SIGKILL"); } catch {}
    });
  }
  await writeFile(join(output, "report.json"), `${JSON.stringify(report, null, 2)}\n`).catch(() => {});
  if (home) await rm(home, { recursive: true, force: true }).catch(() => {});
}
