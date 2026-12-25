// `orvlet service install|status|restart|uninstall|run` (row 3173, specs/headless-server.md "Background
// service"): a per-user launchd agent (macOS) or systemd user unit (Linux) that keeps the GUI-less Local Host running.
// Nothing is downloaded, no tunnel or relay is created, and uninstall keeps every user file.
import { parseLocalHostServiceArgs } from "./service-options.js";
import { execFile } from "node:child_process";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { resolveSelfInvocation } from "../self-invocation.js";
import { serveStateDir } from "./config-files.js";
import {
  buildLaunchdPlist,
  buildSystemdUnit,
  parseServiceEnv,
  serviceProblem,
  type ServiceProblem,
} from "./service-unit.js";
import {
  readProtectDropInSummary,
  resolveProtectDropInPath,
  runRestoreOomdWatch,
  runServiceProtect,
} from "./user-manager-oom.js";

const run = promisify(execFile);

export const SERVICE_USAGE = `Usage: orvlet service install [--port <n>] [--workspace <dir>]... [--host <address> --lan]
       orvlet service status | restart | uninstall
       orvlet service protect [--status | --remove | --dry-run] [--oom-score-adjust <n>]

Installs \`orvlet serve\` as a user background service (launchd agent on macOS, systemd user unit on Linux).
It listens on loopback by default. --host <address> --lan opts in to LAN/Tailscale. Settings go in
~/.orvlet/service.env (KEY=value lines; PATH and HOME are protected). Uninstall removes only the service
unit and keeps all tasks, settings and credentials. \`protect\` manages a Linux systemd OOM drop-in.
`;

import type { ServiceCommandContext } from "./service-contract.js";
export type { ServiceCommandContext } from "./service-contract.js";

const exists = (path: string) => stat(path).then(() => true, () => false);

interface ServiceEnvironment {
  platform: NodeJS.Platform;
  home: string;
  uid: number;
  label: string;
  unitPath: string;
  logPath: string;
  envFile: string;
}

function serviceEnvironment(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): ServiceEnvironment {
  const home = env.HOME?.trim() || homedir();
  const label = env.ORVLET_SERVICE_LABEL?.trim() || "com.orvlet.serve";
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(label)) throw new Error("Invalid service label: use letters, digits, dots, underscores or hyphens.");
  const unitDir =
    env.ORVLET_SERVICE_UNIT_DIR?.trim() ||
    (platform === "darwin" ? join(home, "Library", "LaunchAgents") : join(env.XDG_CONFIG_HOME?.trim() || join(home, ".config"), "systemd", "user"));
  const unitName = platform === "darwin" ? `${label}.plist` : `${label.replace(/^com\.orvlet\./u, "orvlet-")}.service`;
  return {
    platform,
    home,
    uid: process.getuid?.() ?? 0,
    label,
    unitPath: join(unitDir, unitName),
    logPath: join(serveStateDir(env), "service.log"),
    envFile: join(home, ".orvlet", "service.env"),
  };
}

async function sh(command: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ ok: boolean; out: string }> {
  try {
    const { stdout, stderr } = await run(command, args, { env, timeout: 30_000 });
    return { ok: true, out: `${stdout}${stderr}`.trim() };
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; message?: string };
    return { ok: false, out: `${failure.stdout ?? ""}${failure.stderr ?? ""}`.trim() || (failure.message ?? "") };
  }
}

function parseInstallArgs(argv: readonly string[], cwd: string): { serveArgs: string[]; error?: string } {
  const serveArgs: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--port" || arg === "--workspace" || arg === "--max-runs" || arg === "--host") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) return { serveArgs, error: `${arg} needs a value.` };
      serveArgs.push(arg, arg === "--workspace" ? resolve(cwd, value) : value);
      index += 1;
    } else if (arg === "--lan") {
      serveArgs.push(arg);
    } else {
      return { serveArgs, error: `Unknown option ${arg}.` };
    }
  }
  if (!serveArgs.includes("--workspace")) serveArgs.push("--workspace", resolve(cwd));
  try { parseLocalHostServiceArgs(serveArgs, cwd); }
  catch (error) { return { serveArgs, error: error instanceof Error ? error.message : "Invalid service options." }; }
  return { serveArgs };
}

async function unitIsLoaded(info: ServiceEnvironment, env: NodeJS.ProcessEnv): Promise<{ loaded: boolean; running: boolean; unknown?: boolean; pid?: number }> {
  if (info.platform === "darwin") {
    const result = await sh("launchctl", ["print", `gui/${info.uid}/${info.label}`], env);
    if (!result.ok) return { loaded: false, running: false, unknown: !/Could not find service|Could not find specified service|not found/iu.test(result.out) };
    const pid = /\bpid = (\d+)/u.exec(result.out)?.[1];
    const running = /\bstate = running\b/u.test(result.out) && pid !== undefined;
    return { loaded: true, running, ...(pid ? { pid: Number(pid) } : {}) };
  }
  const unit = info.unitPath.split("/").pop() ?? "";
  const result = await sh("systemctl", ["--user", "show", unit, "-p", "LoadState,ActiveState,MainPID"], env);
  if (!result.ok) return { loaded: false, running: false, unknown: true };
  if (/LoadState=not-found/u.test(result.out)) return { loaded: false, running: false };
  const active = /ActiveState=(\w+)/u.exec(result.out)?.[1] === "active";
  const pid = Number(/MainPID=(\d+)/u.exec(result.out)?.[1] ?? "0");
  return { loaded: true, running: active && pid > 0, ...(pid > 0 ? { pid } : {}) };
}

/** launchd may acknowledge bootout before the old registration has disappeared. */
async function stopLaunchd(info: ServiceEnvironment, context: ServiceCommandContext): Promise<boolean> {
  const before = await unitIsLoaded(info, context.env);
  if (before.unknown) return false;
  if (!before.loaded) return true;
  const stopped = await sh("launchctl", ["bootout", `gui/${info.uid}/${info.label}`], context.env);
  if (!stopped.ok) return false;
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const state = await unitIsLoaded(info, context.env);
    if (state.unknown) return false;
    if (!state.loaded) return true;
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

async function processStartMs(pid: number, env: NodeJS.ProcessEnv): Promise<number | null> {
  const result = await sh("ps", ["-o", "etime=", "-p", String(pid)], env);
  if (!result.ok) return null;
  const match = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/u.exec(result.out.trim());
  if (!match) return null;
  const [, days, hours, minutes, seconds] = match;
  const elapsed = (((Number(days ?? 0) * 24 + Number(hours ?? 0)) * 60 + Number(minutes)) * 60 + Number(seconds)) * 1000;
  return Date.now() - elapsed;
}

async function install(context: ServiceCommandContext, info: ServiceEnvironment): Promise<number> {
  if (info.platform !== "darwin" && info.platform !== "linux") {
    context.stderr.write("Background services are supported on macOS and Linux only.\n");
    return 1;
  }
  const parsed = parseInstallArgs(context.argv.slice(1), context.cwd());
  if (parsed.error) {
    context.stderr.write(`${parsed.error}\n`);
    return 2;
  }
  if (parsed.serveArgs.includes("--lan")) context.stderr.write("Warning: paired devices can reach the selected LAN/Tailscale address. Share the pairing code only with devices you trust.\n");
  const self = resolveSelfInvocation();
  const options = {
    label: info.label,
    file: self.file,
    prefixArgs: self.prefixArgs,
    invocationEnv: self.env,
    serveArgs: parsed.serveArgs,
    logPath: info.logPath,
    home: info.home,
    path: context.env.PATH ?? "/usr/bin:/bin:/usr/sbin:/sbin",
  };
  await mkdir(dirname(info.unitPath), { recursive: true });
  await mkdir(dirname(info.logPath), { recursive: true, mode: 0o700 });
  await writeFile(info.unitPath, info.platform === "darwin" ? buildLaunchdPlist(options) : buildSystemdUnit(options), { mode: 0o644 });
  if (!(await exists(info.envFile))) {
    await mkdir(dirname(info.envFile), { recursive: true, mode: 0o700 });
    await writeFile(info.envFile, "# Settings for the Orvlet background service, one KEY=value per line.\n# PATH and HOME are protected and cannot be set here.\n", { mode: 0o600 });
  }
  if (info.platform === "darwin") {
    if (!await stopLaunchd(info, context)) {
      context.stderr.write("launchd could not confirm the previous service stopped. The unit was kept.\n");
      return 1;
    }
    const loaded = await sh("launchctl", ["bootstrap", `gui/${info.uid}`, info.unitPath], context.env);
    if (!loaded.ok) {
      context.stderr.write(`launchctl could not load the service: ${loaded.out}\n`);
      return 1;
    }
  } else {
    const unit = info.unitPath.split("/").pop() ?? "";
    const reload = await sh("systemctl", ["--user", "daemon-reload"], context.env);
    if (!reload.ok) {
      context.stderr.write(`systemd could not reload the unit: ${reload.out}\n`);
      return 1;
    }
    const enabled = await sh("systemctl", ["--user", "enable", "--now", unit], context.env);
    if (!enabled.ok) {
      context.stderr.write(`systemd could not start the service: ${enabled.out}\n`);
      return 1;
    }
  }
  context.stdout.write(`Installed ${info.unitPath}\nLog: ${info.logPath}\nSettings file: ${info.envFile}\n`);
  return 0;
}

async function status(context: ServiceCommandContext, info: ServiceEnvironment): Promise<number> {
  const installed = await exists(info.unitPath);
  const state = installed ? await unitIsLoaded(info, context.env) : { loaded: false, running: false };
  let changedSinceStart = false;
  if (state.running && state.pid) {
    const started = await processStartMs(state.pid, context.env);
    if (started !== null) {
      for (const file of [info.unitPath, info.envFile]) {
        const modified = await stat(file).then((entry) => entry.mtimeMs, () => 0);
        if (modified > started + 1000) changedSinceStart = true;
      }
    }
  }
  let lingerOff = false;
  if (info.platform === "linux" && installed) {
    const user = context.env.USER?.trim() || "";
    const linger = user ? await sh("loginctl", ["show-user", user, "-p", "Linger"], context.env) : { ok: false, out: "" };
    lingerOff = linger.ok && /Linger=no/u.test(linger.out);
  }
  const problem: ServiceProblem | null = serviceProblem({ installed, running: state.running, changedSinceStart, lingerOff });
  context.stdout.write(`Service: ${!installed ? "not installed" : state.running ? "running" : "stopped"}\n`);
  context.stdout.write(`Unit: ${info.unitPath}\nLog: ${info.logPath}\nSettings file: ${info.envFile}\n`);
  if (info.platform === "linux" && installed) {
    const protection = await readProtectDropInSummary(info.unitPath);
    context.stdout.write(`OOM protection: ${protection}\n`);
  }
  if (problem) {
    context.stdout.write(`Problem: ${problem}\n`);
    if (problem === "linger-disabled") context.stdout.write(`Recovery: loginctl enable-linger ${context.env.USER ?? "$USER"}\n`);
    if (problem === "service-stopped") context.stdout.write("Recovery: orvlet service restart\n");
    if (problem === "restart-pending") context.stdout.write("Recovery: orvlet service restart (the unit or service.env changed after the service started)\n");
  }
  return installed && !problem ? 0 : installed ? 3 : 1;
}

async function restart(context: ServiceCommandContext, info: ServiceEnvironment): Promise<number> {
  if (!(await exists(info.unitPath))) {
    context.stderr.write("The service is not installed. Run `orvlet service install` first.\n");
    return 1;
  }
  if (info.platform === "linux") {
    const reload = await sh("systemctl", ["--user", "daemon-reload"], context.env);
    if (!reload.ok) {
      context.stderr.write(`systemd could not reload the unit: ${reload.out}\n`);
      return 1;
    }
    if (await exists(resolveProtectDropInPath(info.unitPath).dropInPath)) {
      await runRestoreOomdWatch(context.env, sh);
    }
  }
  const result =
    info.platform === "darwin"
      ? await sh("launchctl", ["kickstart", "-k", `gui/${info.uid}/${info.label}`], context.env)
      : await sh("systemctl", ["--user", "restart", info.unitPath.split("/").pop() ?? ""], context.env);
  if (!result.ok) {
    context.stderr.write(`The service could not be restarted: ${result.out}\n`);
    return 1;
  }
  context.stdout.write("Restarted.\n");
  return 0;
}

async function uninstall(context: ServiceCommandContext, info: ServiceEnvironment): Promise<number> {
  const state = await unitIsLoaded(info, context.env);
  if (state.unknown) {
    context.stderr.write("The service manager could not confirm the unit state; the unit was kept.\n");
    return 1;
  }
  if (state.loaded) {
    const stopped = info.platform === "darwin"
      ? await sh("launchctl", ["bootout", `gui/${info.uid}/${info.label}`], context.env)
      : await sh("systemctl", ["--user", "disable", "--now", info.unitPath.split("/").pop() ?? ""], context.env);
    if (!stopped.ok) {
      context.stderr.write(`The service could not be stopped; the unit was kept: ${stopped.out}\n`);
      return 1;
    }
  }
  const existed = await exists(info.unitPath);
  await rm(info.unitPath, { force: true });
  if (info.platform === "linux") await sh("systemctl", ["--user", "daemon-reload"], context.env);
  context.stdout.write(existed ? `Removed ${info.unitPath}. Your tasks, settings and credentials were kept.\n` : "The service was not installed. Nothing was removed.\n");
  return 0;
}

/** The process the unit starts: loads `service.env` (protected keys ignored), then starts the Local Host. */
async function runInsideService(context: ServiceCommandContext, info: ServiceEnvironment): Promise<number> {
  const text = await readFile(info.envFile, "utf8").catch(() => "");
  const { values, rejected } = parseServiceEnv(text);
  for (const key of rejected) context.stderr.write(`service.env: ignored ${key}\n`);
  const env = { ...context.env, ...values };
  const { runLocalHostService } = await import("./local-host-service.js");
  return runLocalHostService({ ...context, env, argv: context.argv.slice(1) }, info.platform);
}

export async function runServiceCommand(context: ServiceCommandContext, platform: NodeJS.Platform = process.platform): Promise<number> {
  const info = serviceEnvironment(context.env, platform);
  switch (context.argv[0]) {
    case "install":
      return install(context, info);
    case "status":
      return status(context, info);
    case "restart":
      return restart(context, info);
    case "uninstall":
      return uninstall(context, info);
    case "protect":
      return runServiceProtect(context, info, sh);
    case "run":
      return runInsideService(context, info);
    default:
      context.stderr.write(SERVICE_USAGE);
      return context.argv[0] === undefined || context.argv[0] === "--help" ? 0 : 2;
  }
}
