// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Linux `systemd` user-manager OOM protection for `orvlet service protect` (specs/headless-server.md,
// row 3307). Manages `<unitDir>/<unit>.d/90-orvlet-protect.conf` and restores `systemd-oomd`'s
// watch on `-.slice` across user-manager reloads. Refuses non-Linux platforms without mutating files.
import { mkdir, readFile, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { ServiceCommandContext } from "./service-contract.js";
import {
  DEFAULT_SYSTEMD_OOM_SCORE_ADJUST,
  MAX_SYSTEMD_OOM_SCORE_ADJUST,
  MIN_SYSTEMD_OOM_SCORE_ADJUST,
  SYSTEMD_PROTECT_DROPIN_NAME,
  buildSystemdProtectDropIn,
  parseSystemdProtectDropIn,
  systemdDropInDirName,
  validateSystemdOomScoreAdjust,
  type ParsedSystemdProtectDropIn,
} from "./service-unit.js";

/**
 * Run after `systemctl --user daemon-reload`. The user manager's `-.slice` shares the cgroup of
 * `user@<uid>.service` and reports it to `systemd-oomd` as `auto` on reload, which drops the system
 * manager's `kill` watch (systemd/systemd#43174). Mirroring that policy onto `-.slice` restores the
 * watch and keeps it through later reloads. Best effort: exits 0 when there is nothing to mirror.
 */
export const RESTORE_OOMD_WATCH_SCRIPT = [
  "unit=$(systemctl --user show --property=ControlGroup --value -- -.slice) || exit 0",
  "unit=${unit##*/}",
  "case $unit in user@*.service) ;; *) exit 0 ;; esac",
  'show() { systemctl show --property="$1" --value "$unit"; }',
  '[ "$(show ManagedOOMMemoryPressure)" = kill ] || exit 0',
  "limit=$(show ManagedOOMMemoryPressureLimit)",
  "case $limit in '' | *[!0-9]*) exit 0 ;; esac",
  // The limit is a fraction of 2^32; set-property takes a percentage.
  "p=$(( (limit * 10000 + 2147483648) / 4294967296 ))",
  'set -- ManagedOOMMemoryPressure=kill "ManagedOOMMemoryPressureLimit=$((p / 100)).$(printf %02d $((p % 100)))%"',
  "duration=$(show ManagedOOMMemoryPressureDurationUSec)",
  'case $duration in "" | infinity) ;; *) set -- "$@" "ManagedOOMMemoryPressureDurationSec=$duration" ;; esac',
  'exec systemctl --user set-property --runtime -- -.slice "$@"',
  "",
].join("\n");

export const SERVICE_PROTECT_USAGE = `Usage: orvlet service protect [--oom-score-adjust <n>]
       orvlet service protect --status
       orvlet service protect --remove [--dry-run]
       orvlet service protect --dry-run [--oom-score-adjust <n>]

Protects the Linux systemd user background service from systemd-oomd and kernel OOM kills under
agent memory pressure by managing <unit>.d/${SYSTEMD_PROTECT_DROPIN_NAME}. Linux with systemd only.
`;

export type ServiceShellRunner = (
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
) => Promise<{ ok: boolean; out: string }>;

export interface ProtectServiceInfo {
  readonly platform: NodeJS.Platform;
  readonly label: string;
  readonly unitPath: string;
}

export type ServiceProtectMode = "apply" | "status" | "remove";

export interface ParsedProtectArgs {
  readonly mode: ServiceProtectMode;
  readonly dryRun: boolean;
  readonly oomScoreAdjust: number;
  readonly hasExplicitOomScore: boolean;
  readonly help?: boolean;
  readonly error?: string;
}

export interface SystemdProtectStatusReport {
  readonly unitInstalled: boolean;
  readonly unitName: string;
  readonly dropInPath: string;
  readonly dropInExists: boolean;
  readonly state: "active" | "drifted" | "not-configured" | "service-not-installed";
  readonly parsed?: ParsedSystemdProtectDropIn;
  readonly memoryControllerAvailable: boolean;
  readonly activeOomScoreAdj?: number;
  readonly managerManagedOom?: string;
  readonly managerOomPolicy?: string;
}

const exists = (filePath: string) => stat(filePath).then(() => true, () => false);

export function resolveProtectDropInPath(unitPath: string): {
  readonly unitName: string;
  readonly dropInDir: string;
  readonly dropInPath: string;
} {
  const unitName = basename(unitPath);
  const dropInDir = join(dirname(unitPath), systemdDropInDirName(unitName));
  return {
    unitName,
    dropInDir,
    dropInPath: join(dropInDir, SYSTEMD_PROTECT_DROPIN_NAME),
  };
}

export function parseProtectArgs(argv: readonly string[]): ParsedProtectArgs {
  let mode: ServiceProtectMode = "apply";
  let sawStatus = false;
  let sawRemove = false;
  let dryRun = false;
  let oomScoreAdjust = DEFAULT_SYSTEMD_OOM_SCORE_ADJUST;
  let hasExplicitOomScore = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") {
      return { mode, dryRun, oomScoreAdjust, hasExplicitOomScore, help: true };
    }
    if (arg === "--status") {
      sawStatus = true;
      mode = "status";
      continue;
    }
    if (arg === "--remove" || arg === "--undo") {
      sawRemove = true;
      mode = "remove";
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    if (arg === "--oom-score-adjust" || arg.startsWith("--oom-score-adjust=")) {
      const rawValue = arg.startsWith("--oom-score-adjust=") ? arg.slice("--oom-score-adjust=".length) : argv[index + 1];
      if (!rawValue || (!arg.includes("=") && rawValue.startsWith("--") && !/^-\d+$/u.test(rawValue))) {
        return { mode, dryRun, oomScoreAdjust, hasExplicitOomScore, error: "--oom-score-adjust needs an integer value." };
      }
      if (!arg.includes("=")) index += 1;
      if (!/^-?\d+$/u.test(rawValue)) {
        return {
          mode,
          dryRun,
          oomScoreAdjust,
          hasExplicitOomScore,
          error: `--oom-score-adjust must be an integer from ${MIN_SYSTEMD_OOM_SCORE_ADJUST} to ${MAX_SYSTEMD_OOM_SCORE_ADJUST}.`,
        };
      }
      try {
        oomScoreAdjust = validateSystemdOomScoreAdjust(Number(rawValue));
        hasExplicitOomScore = true;
      } catch (error) {
        return {
          mode,
          dryRun,
          oomScoreAdjust,
          hasExplicitOomScore,
          error: error instanceof Error ? error.message : "Invalid --oom-score-adjust value.",
        };
      }
      continue;
    }
    return { mode, dryRun, oomScoreAdjust, hasExplicitOomScore, error: `Unknown option ${arg}.` };
  }

  if (sawStatus && sawRemove) {
    return { mode, dryRun, oomScoreAdjust, hasExplicitOomScore, error: "Choose either --status or --remove, not both." };
  }
  if (sawStatus && dryRun) {
    return { mode, dryRun, oomScoreAdjust, hasExplicitOomScore, error: "--status cannot be combined with --dry-run." };
  }
  if ((sawStatus || sawRemove) && hasExplicitOomScore) {
    return { mode, dryRun, oomScoreAdjust, hasExplicitOomScore, error: "--oom-score-adjust applies only when installing protection." };
  }

  return { mode, dryRun, oomScoreAdjust, hasExplicitOomScore };
}

/** Runs `RESTORE_OOMD_WATCH_SCRIPT` best-effort after `systemctl --user daemon-reload`. */
export async function runRestoreOomdWatch(env: NodeJS.ProcessEnv, sh: ServiceShellRunner): Promise<void> {
  await sh("/bin/sh", ["-c", RESTORE_OOMD_WATCH_SCRIPT], env).catch(() => undefined);
}

/** Reads whether the Linux memory cgroup controller is enabled (true when unknown). */
export async function isMemoryControllerAvailable(env: NodeJS.ProcessEnv): Promise<boolean> {
  const cgroupRoot = env.ORVLET_SERVICE_CGROUP_ROOT?.trim() || "/sys/fs/cgroup";
  try {
    const controllers = await readFile(join(cgroupRoot, "cgroup.controllers"), "utf8");
    return controllers.trim().split(/\s+/u).includes("memory");
  } catch {
    return true;
  }
}

/** Read-only inspection of the systemd OOM protection drop-in and live service properties. */
export async function inspectSystemdProtection(
  info: ProtectServiceInfo,
  env: NodeJS.ProcessEnv,
  sh: ServiceShellRunner,
): Promise<SystemdProtectStatusReport> {
  const { unitName, dropInPath } = resolveProtectDropInPath(info.unitPath);
  const unitInstalled = await exists(info.unitPath);
  const dropInExists = await exists(dropInPath);
  const memoryControllerAvailable = await isMemoryControllerAvailable(env);

  let parsed: ParsedSystemdProtectDropIn | undefined;
  if (dropInExists) {
    const text = await readFile(dropInPath, "utf8").catch(() => "");
    parsed = parseSystemdProtectDropIn(text);
  }

  let managerManagedOom: string | undefined;
  let managerOomPolicy: string | undefined;
  let activeOomScoreAdj: number | undefined;
  if (unitInstalled) {
    const shown = await sh(
      "systemctl",
      ["--user", "show", unitName, "-p", "ManagedOOMMemoryPressure,OOMPolicy,OOMScoreAdjust,MainPID"],
      env,
    );
    if (shown.ok) {
      const mOom = /^ManagedOOMMemoryPressure=(.+)$/mu.exec(shown.out)?.[1]?.trim();
      const policy = /^OOMPolicy=(.+)$/mu.exec(shown.out)?.[1]?.trim();
      const pidText = /^MainPID=(\d+)$/mu.exec(shown.out)?.[1];
      if (mOom) managerManagedOom = mOom;
      if (policy) managerOomPolicy = policy;
      const pid = pidText ? Number(pidText) : 0;
      if (pid > 0) {
        const procRoot = env.ORVLET_SERVICE_PROC_ROOT?.trim() || "/proc";
        const scoreText = await readFile(join(procRoot, String(pid), "oom_score_adj"), "utf8")
          .then((value) => value.trim())
          .catch(() => "");
        if (/^-?\d+$/u.test(scoreText)) activeOomScoreAdj = Number(scoreText);
      }
    }
  }

  const state: SystemdProtectStatusReport["state"] = !unitInstalled
    ? "service-not-installed"
    : !dropInExists
      ? "not-configured"
      : parsed?.valid
        ? "active"
        : "drifted";

  return {
    unitInstalled,
    unitName,
    dropInPath,
    dropInExists,
    state,
    ...(parsed ? { parsed } : {}),
    memoryControllerAvailable,
    ...(activeOomScoreAdj !== undefined ? { activeOomScoreAdj } : {}),
    ...(managerManagedOom !== undefined ? { managerManagedOom } : {}),
    ...(managerOomPolicy !== undefined ? { managerOomPolicy } : {}),
  };
}

/** Checks only the drop-in file on disk (no subprocess calls), suitable for `orvlet service status`. */
export async function readProtectDropInSummary(unitPath: string): Promise<"configured" | "drifted" | "not configured"> {
  const { dropInPath } = resolveProtectDropInPath(unitPath);
  if (!(await exists(dropInPath))) return "not configured";
  const text = await readFile(dropInPath, "utf8").catch(() => "");
  return parseSystemdProtectDropIn(text).valid ? "configured" : "drifted";
}

/** Executes `orvlet service protect [--status | --remove | --dry-run] [--oom-score-adjust <n>]`. */
export async function runServiceProtect(
  context: ServiceCommandContext,
  info: ProtectServiceInfo,
  sh: ServiceShellRunner,
): Promise<number> {
  const parsed = parseProtectArgs(context.argv.slice(1));
  if (parsed.help) {
    context.stdout.write(SERVICE_PROTECT_USAGE);
    return 0;
  }
  if (parsed.error) {
    context.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  if (info.platform !== "linux") {
    context.stderr.write("Service OOM protection is supported on Linux with systemd only.\n");
    return 1;
  }

  const { dropInDir, dropInPath } = resolveProtectDropInPath(info.unitPath);

  if (parsed.mode === "status") {
    const report = await inspectSystemdProtection(info, context.env, sh);
    const label =
      report.state === "active"
        ? "active"
        : report.state === "drifted"
          ? "drifted"
          : report.state === "not-configured"
            ? "not configured"
            : "service not installed";
    context.stdout.write(`OOM protection: ${label}\n`);
    context.stdout.write(`Unit: ${info.unitPath}\nDrop-in: ${report.dropInPath}\n`);
    if (report.parsed) {
      context.stdout.write(
        `Directives: ManagedOOMMemoryPressure=${report.parsed.managedOomMemoryPressure ?? "(unset)"} OOMPolicy=${report.parsed.oomPolicy ?? "(unset)"} OOMScoreAdjust=${report.parsed.oomScoreAdjust ?? "(unset)"}\n`,
      );
    }
    if (!report.memoryControllerAvailable) {
      context.stdout.write(
        "Memory controller: unavailable (enable the kernel memory cgroup controller for full systemd-oomd cgroup protection).\n",
      );
    }
    if (report.activeOomScoreAdj !== undefined) {
      context.stdout.write(`Live oom_score_adj: ${report.activeOomScoreAdj}\n`);
    }
    if (report.state === "not-configured" || report.state === "drifted") {
      context.stdout.write("Recovery: orvlet service protect\n");
    }
    return report.state === "active" ? 0 : report.state === "service-not-installed" ? 1 : 3;
  }

  if (parsed.mode === "remove") {
    const existed = await exists(dropInPath);
    if (parsed.dryRun) {
      context.stdout.write(
        existed
          ? `Dry run: would remove ${dropInPath} and reload systemd user units.\n`
          : `Dry run: ${dropInPath} is not present; nothing would be removed.\n`,
      );
      return 0;
    }
    if (!existed) {
      context.stdout.write("Orvlet service OOM protection is not configured.\n");
      return 0;
    }
    await rm(dropInPath, { force: true });
    await rmdir(dropInDir).catch(() => undefined);
    const reload = await sh("systemctl", ["--user", "daemon-reload"], context.env);
    if (!reload.ok) {
      context.stderr.write(`systemd could not reload the user units after removing protection: ${reload.out}\n`);
      return 1;
    }
    await runRestoreOomdWatch(context.env, sh);
    context.stdout.write(
      `Removed ${dropInPath}. Run \`orvlet service restart\` to restore the running service's default OOM score.\n`,
    );
    return 0;
  }

  // Apply mode
  const contents = buildSystemdProtectDropIn({ oomScoreAdjust: parsed.oomScoreAdjust });
  if (parsed.dryRun) {
    context.stdout.write(
      [
        `Dry run: would write ${dropInPath}:`,
        contents.trimEnd(),
        "Dry run: would run `systemctl --user daemon-reload` and mirror active user-manager systemd-oomd watch onto -.slice.",
        "",
      ].join("\n"),
    );
    return 0;
  }

  if (!(await exists(info.unitPath))) {
    context.stderr.write("The service is not installed. Run `orvlet service install` first.\n");
    return 1;
  }

  await mkdir(dropInDir, { recursive: true });
  await writeFile(dropInPath, contents, { mode: 0o644 });
  const reload = await sh("systemctl", ["--user", "daemon-reload"], context.env);
  if (!reload.ok) {
    context.stderr.write(`systemd could not reload the user units: ${reload.out}\n`);
    return 1;
  }
  await runRestoreOomdWatch(context.env, sh);
  context.stdout.write(
    `Protected ${info.unitPath}\nDrop-in: ${dropInPath}\nRun \`orvlet service restart\` to apply OOMScoreAdjust to a running service. Undo with \`orvlet service protect --remove\`.\n`,
  );
  return 0;
}
