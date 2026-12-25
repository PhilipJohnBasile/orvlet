// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/service-protect.row3307.test.ts
// Isolated CPU-only fixture tests for Linux `orvlet service protect` (row 3307): never touches host systemd units.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { runServiceCommand } from "../src/serve/service-command.js";
import {
  DEFAULT_SYSTEMD_OOM_SCORE_ADJUST,
  SYSTEMD_PROTECT_DROPIN_NAME,
  buildSystemdProtectDropIn,
  parseSystemdProtectDropIn,
  systemdDropInDirName,
} from "../src/serve/service-unit.js";
import { RESTORE_OOMD_WATCH_SCRIPT } from "../src/serve/user-manager-oom.js";

async function createProtectFixture(
  t: { after(fn: () => Promise<void>): void },
  options: { installUnit?: boolean; oomdKill?: boolean; reloadFail?: boolean; memoryController?: boolean } = {},
) {
  const home = await mkdtemp(join(tmpdir(), "row3307-protect-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const bin = join(home, "bin");
  const unitDir = join(home, "systemd-user");
  const cgroupRoot = join(home, "cgroup");
  const procRoot = join(home, "proc");
  await mkdir(bin, { recursive: true });
  await mkdir(unitDir, { recursive: true });
  await mkdir(cgroupRoot, { recursive: true });
  await mkdir(join(procRoot, "4242"), { recursive: true });

  await writeFile(
    join(cgroupRoot, "cgroup.controllers"),
    options.memoryController === false ? "cpuset cpu io pids\n" : "cpuset cpu io memory pids\n",
  );
  await writeFile(join(procRoot, "4242", "oom_score_adj"), "-200\n");

  const recordFile = join(home, "systemctl.log");
  const modeFile = join(home, "systemctl.mode");
  await writeFile(modeFile, options.reloadFail ? "reload-fail" : "ok");

  await writeFile(
    join(bin, "systemctl"),
    `#!/bin/sh
printf '%s\\n' "$*" >> '${recordFile}'
mode=$(/bin/cat '${modeFile}')
case "$*" in
  *"--user daemon-reload"*)
    [ "$mode" = "reload-fail" ] && { echo "reload failed" >&2; exit 1; }
    exit 0
    ;;
  *"--user show --property=ControlGroup --value -- -.slice"*)
    echo "/user.slice/user-1000.slice/user@1000.service"
    exit 0
    ;;
  *"show --property=ManagedOOMMemoryPressure --value user@1000.service"*)
    echo "${options.oomdKill ? "kill" : "auto"}"
    exit 0
    ;;
  *"show --property=ManagedOOMMemoryPressureLimit --value user@1000.service"*)
    echo "2147483648"
    exit 0
    ;;
  *"show --property=ManagedOOMMemoryPressureDurationUSec --value user@1000.service"*)
    echo "20s"
    exit 0
    ;;
  *"--user set-property --runtime -- -.slice"*)
    exit 0
    ;;
  *"--user show "*"-p ManagedOOMMemoryPressure,OOMPolicy,OOMScoreAdjust,MainPID"*)
    printf 'ManagedOOMMemoryPressure=omit\\nOOMPolicy=continue\\nOOMScoreAdjust=-200\\nMainPID=4242\\n'
    exit 0
    ;;
esac
exit 0
`,
    { mode: 0o700 },
  );

  const label = "com.orvlet.row3307.test";
  const unitName = "orvlet-row3307.test.service";
  const unitPath = join(unitDir, unitName);
  const dropInDir = join(unitDir, `${unitName}.d`);
  const dropInPath = join(dropInDir, SYSTEMD_PROTECT_DROPIN_NAME);
  if (options.installUnit !== false) {
    await writeFile(unitPath, "[Unit]\nDescription=Fixture\n[Service]\nExecStart=/bin/true\n", { mode: 0o644 });
  }

  const env: NodeJS.ProcessEnv = {
    HOME: home,
    USER: "row3307",
    PATH: `${bin}:/usr/bin:/bin`,
    ORVLET_SERVICE_LABEL: label,
    ORVLET_SERVICE_UNIT_DIR: unitDir,
    ORVLET_SERVICE_CGROUP_ROOT: cgroupRoot,
    ORVLET_SERVICE_PROC_ROOT: procRoot,
  };

  const call = async (argv: readonly string[], platform: NodeJS.Platform = "linux") => {
    let stdoutText = "";
    let stderrText = "";
    const stdout = new Writable({
      write(chunk, _enc, done) {
        stdoutText += chunk.toString();
        done();
      },
    });
    const stderr = new Writable({
      write(chunk, _enc, done) {
        stderrText += chunk.toString();
        done();
      },
    });
    const code = await runServiceCommand(
      { argv, env, cwd: () => home, version: "test", stdout, stderr },
      platform,
    );
    return { code, stdout: stdoutText, stderr: stderrText };
  };

  const recordedCommands = async () =>
    (await readFile(recordFile, "utf8").catch(() => ""))
      .trim()
      .split("\n")
      .filter(Boolean);

  return { home, unitDir, unitPath, dropInDir, dropInPath, modeFile, call, recordedCommands };
}

test("pure drop-in builder/parser validates directives and rejects unsafe unit names or out-of-range OOM scores", () => {
  const text = buildSystemdProtectDropIn();
  assert.match(text, /ManagedOOMMemoryPressure=omit/u);
  assert.match(text, /OOMPolicy=continue/u);
  assert.match(text, new RegExp(`OOMScoreAdjust=${DEFAULT_SYSTEMD_OOM_SCORE_ADJUST}`, "u"));

  const parsed = parseSystemdProtectDropIn(text);
  assert.equal(parsed.valid, true);
  assert.equal(parsed.managedOomMemoryPressure, "omit");
  assert.equal(parsed.oomPolicy, "continue");
  assert.equal(parsed.oomScoreAdjust, -200);

  assert.equal(parseSystemdProtectDropIn("[Service]\nManagedOOMMemoryPressure=auto\nOOMPolicy=kill\n").valid, false);
  assert.match(buildSystemdProtectDropIn({ oomScoreAdjust: -500 }), /OOMScoreAdjust=-500/u);
  assert.throws(() => buildSystemdProtectDropIn({ oomScoreAdjust: -901 }), /integer from -900 to 0/u);
  assert.throws(() => buildSystemdProtectDropIn({ oomScoreAdjust: 10 }), /integer from -900 to 0/u);
  assert.equal(systemdDropInDirName("orvlet-serve.service"), "orvlet-serve.service.d");
  assert.throws(() => systemdDropInDirName("../escape.service"), /Invalid systemd service unit name/u);
  assert.match(RESTORE_OOMD_WATCH_SCRIPT, /ManagedOOMMemoryPressure=kill/u);
});

test("non-Linux platforms refuse `service protect` cleanly in English without mutating files or running systemctl", async (t) => {
  const f = await createProtectFixture(t);
  for (const platform of ["darwin", "win32"] as const) {
    for (const argv of [["protect"], ["protect", "--status"], ["protect", "--remove"], ["protect", "--dry-run"]]) {
      const res = await f.call(argv, platform);
      assert.equal(res.code, 1);
      assert.match(res.stderr, /Linux with systemd only/u);
    }
  }
  await assert.rejects(stat(f.dropInPath));
  assert.deepEqual(await f.recordedCommands(), []);
});

test("--dry-run prints the exact drop-in plan without touching disk or running systemctl", async (t) => {
  const f = await createProtectFixture(t);
  const dryApply = await f.call(["protect", "--dry-run", "--oom-score-adjust", "-300"], "linux");
  assert.equal(dryApply.code, 0);
  assert.match(dryApply.stdout, /Dry run: would write/u);
  assert.match(dryApply.stdout, /ManagedOOMMemoryPressure=omit/u);
  assert.match(dryApply.stdout, /OOMPolicy=continue/u);
  assert.match(dryApply.stdout, /OOMScoreAdjust=-300/u);
  await assert.rejects(stat(f.dropInPath));
  assert.deepEqual(await f.recordedCommands(), []);

  const dryRemove = await f.call(["protect", "--remove", "--dry-run"], "linux");
  assert.equal(dryRemove.code, 0);
  assert.match(dryRemove.stdout, /Dry run:/u);
  assert.deepEqual(await f.recordedCommands(), []);
});

test("Linux apply writes drop-in, reloads systemd, mirrors active oomd watch, and --status reports active/drifted/missing", async (t) => {
  const f = await createProtectFixture(t, { oomdKill: true });

  // Before apply: --status reports not configured (exit 3) without mutating disk.
  const before = await f.call(["protect", "--status"], "linux");
  assert.equal(before.code, 3);
  assert.match(before.stdout, /OOM protection: not configured/u);
  await assert.rejects(stat(f.dropInPath));

  // Apply writes drop-in, reloads systemd, and restores systemd-oomd watch onto -.slice.
  const applied = await f.call(["protect"], "linux");
  assert.equal(applied.code, 0, applied.stderr);
  assert.match(applied.stdout, /Protected /u);
  const dropInText = await readFile(f.dropInPath, "utf8");
  assert.equal(parseSystemdProtectDropIn(dropInText).valid, true);
  const commands = await f.recordedCommands();
  assert.ok(commands.includes("--user daemon-reload"));
  assert.ok(
    commands.some((cmd) =>
      cmd.includes("--user set-property --runtime -- -.slice ManagedOOMMemoryPressure=kill ManagedOOMMemoryPressureLimit=50.00% ManagedOOMMemoryPressureDurationSec=20s"),
    ),
    `expected oomd watch restore command in: ${commands.join(" | ")}`,
  );

  // After apply: --status exits 0 and includes live oom_score_adj from isolated proc root.
  const active = await f.call(["protect", "--status"], "linux");
  assert.equal(active.code, 0);
  assert.match(active.stdout, /OOM protection: active/u);
  assert.match(active.stdout, /Live oom_score_adj: -200/u);

  // Drifted drop-in is detected cleanly by --status (exit 3).
  await writeFile(f.dropInPath, "[Service]\nManagedOOMMemoryPressure=auto\nOOMPolicy=kill\n");
  const drifted = await f.call(["protect", "--status"], "linux");
  assert.equal(drifted.code, 3);
  assert.match(drifted.stdout, /OOM protection: drifted/u);
});

test("--remove / --undo removes only Orvlet's drop-in, preserves sibling user drop-ins & unit, and surfaces reload failures", async (t) => {
  const f = await createProtectFixture(t);
  assert.equal((await f.call(["protect"], "linux")).code, 0);
  const siblingDropIn = join(f.dropInDir, "99-user-custom.conf");
  await writeFile(siblingDropIn, "[Service]\nEnvironment=CUSTOM=1\n");

  const removed = await f.call(["protect", "--remove"], "linux");
  assert.equal(removed.code, 0, removed.stderr);
  await assert.rejects(stat(f.dropInPath));
  assert.equal(await readFile(siblingDropIn, "utf8"), "[Service]\nEnvironment=CUSTOM=1\n");
  assert.ok((await readFile(f.unitPath, "utf8")).includes("Description=Fixture"));

  // Second --undo when already absent is a clean no-op (exit 0).
  const alreadyGone = await f.call(["protect", "--undo"], "linux");
  assert.equal(alreadyGone.code, 0);
  assert.match(alreadyGone.stdout, /not configured/u);

  // Removing when dropInDir has no siblings also cleans up the empty directory.
  await rm(siblingDropIn);
  assert.equal((await f.call(["protect"], "linux")).code, 0);
  assert.equal((await f.call(["protect", "--remove"], "linux")).code, 0);
  await assert.rejects(stat(f.dropInDir));

  // Failed daemon-reload propagates exit 1 cleanly.
  await writeFile(f.modeFile, "reload-fail");
  const failedReload = await f.call(["protect"], "linux");
  assert.equal(failedReload.code, 1);
  assert.match(failedReload.stderr, /could not reload/u);
});

test("missing service unit and conflicting CLI flags fail cleanly", async (t) => {
  const f = await createProtectFixture(t, { installUnit: false, memoryController: false });
  const notInstalled = await f.call(["protect"], "linux");
  assert.equal(notInstalled.code, 1);
  assert.match(notInstalled.stderr, /not installed/u);

  const statusMissing = await f.call(["protect", "--status"], "linux");
  assert.equal(statusMissing.code, 1);
  assert.match(statusMissing.stdout, /Memory controller: unavailable/u);

  for (const badArgs of [
    ["protect", "--status", "--remove"],
    ["protect", "--status", "--dry-run"],
    ["protect", "--remove", "--oom-score-adjust", "-100"],
    ["protect", "--oom-score-adjust", "50"],
    ["protect", "--bogus"],
  ]) {
    const res = await f.call(badArgs, "linux");
    assert.equal(res.code, 2, `expected exit 2 for ${badArgs.join(" ")}`);
  }
});
