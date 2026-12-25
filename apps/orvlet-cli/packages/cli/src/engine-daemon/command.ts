// `orvlet engine up|down|status|ps|ls|load|unload` (specs/persistent-provider-hosts.md, "Engine
// daemon from the command line"): the Orvlet Engine as a headless daemon, without the desktop app.
// The daemon is the provider host keeper shared with Main, run by this CLI as `orvlet engine
// __keeper`, detached in its own session. Every command talks to it over its private Unix socket
// with the attach token from its record; the engine token is never printed.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { buildOrvletEngineOptions, type OrvletEngineOptionSettings } from "@orvlet/shared/orvlet-engine-options";
import { orvletEngineModelSchema, orvletEngineStatusSchema, type OrvletEngineStatus } from "@orvlet/shared/orvlet-engine";
import {
  connectProviderHostControl,
  findRunningProviderHost,
  isProviderHostKeeperProcess,
  type ProviderHostControl,
} from "@orvlet/shared/provider-host-control";
import type { ProviderHostKeeperConfig } from "@orvlet/shared/provider-host-keeper";
import { processIsAlive, providerHostFolderForHome, removeProviderHostRecord } from "@orvlet/shared/provider-host-record";
import { parseEngineDaemonArgs, ENGINE_DAEMON_USAGE, type Parsed } from "./args.js";
import { formatDaemonStatus, modelLine } from "./format.js";
import { runAppBenchCommand, runChatCommand, runImport, runLoad, runPs, type ModelCommandContext } from "./model-commands.js";
import { runDecisionCommand } from "./decide.js";
import { resumeLastPickedModel } from "./last-model.js";

export { ENGINE_DAEMON_COMMANDS, ENGINE_DAEMON_USAGE, isEngineDaemonCommand, parseEngineDaemonArgs } from "./args.js";
export { formatDaemonStatus, formatLoadedModel, formatResidentSlots } from "./format.js";

export const DEFAULT_DAEMON_IDLE_MINUTES = 120;
const DOWN_WAIT_MS = 8_000;

export interface EngineDaemonContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  /** How the keeper is started; defaults to this CLI (`orvlet engine __keeper`). Test seam. */
  keeperCommand?: { file: string; args: string[] };
  /** Candidate engine executables when neither --engine nor $ORVLET_ENGINE_EXECUTABLE names one. */
  defaultEngineCandidates?: readonly string[];
  /** `chat` input; defaults to the process's stdin. */
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
}

/** The desktop home: `$ORVLET_DESKTOP_HOME_DIR`, else `$HOME`, else the account's home. */
export function resolveDesktopHome(env: NodeJS.ProcessEnv): string {
  return env.ORVLET_DESKTOP_HOME_DIR?.trim() || env.HOME?.trim() || homedir();
}

/** The desktop settings file (`{home}/.orvlet/v2/setting.json`); shared with the CLI's voice input. */
export function readDesktopSettings(home: string): Record<string, unknown> {
  const path = join(home, ".orvlet", "v2", "setting.json");
  try {
    if (!existsSync(path)) return {};
    const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    // An unreadable settings file leaves the defaults.
    return {};
  }
}

/** `{base}/.orvlet`: `$ORVLET_DATA_BASE_DIR`, else the settings' `dataBaseDir`, else the home. */
export function resolveDesktopDataRoot(env: NodeJS.ProcessEnv, home: string, settings: Record<string, unknown>): string {
  const configured = typeof settings.dataBaseDir === "string" ? settings.dataBaseDir.trim() : "";
  return join(env.ORVLET_DATA_BASE_DIR?.trim() || configured || home, ".orvlet");
}

/**
 * Where the engine executable is looked for: `--engine`, then `$ORVLET_ENGINE_EXECUTABLE`, then the
 * installed app's bundled engine. Shared with the one-shot engine tools (engine-tools/command.ts).
 */
export function engineExecutableCandidates(
  env: NodeJS.ProcessEnv,
  explicit: string | undefined,
  defaults?: readonly string[],
): string[] {
  if (explicit) return [explicit];
  if (env.ORVLET_ENGINE_EXECUTABLE?.trim()) return [env.ORVLET_ENGINE_EXECUTABLE.trim()];
  const bundled = join("Orvlet.app", "Contents", "Resources", "orvlet-engine", "orvlet-engine");
  return [...(defaults ?? [join("/Applications", bundled), join(homedir(), "Applications", bundled)])];
}

function engineCandidates(env: NodeJS.ProcessEnv, context: EngineDaemonContext, parsed: Parsed): string[] {
  return engineExecutableCandidates(env, parsed.engine, context.defaultEngineCandidates);
}

/** The first candidate that is an executable file, or undefined. */
export async function firstExecutable(candidates: readonly string[]): Promise<string | undefined> {
  for (const candidate of candidates) {
    if (await isExecutable(candidate)) return candidate;
  }
  return undefined;
}

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isTruthy(value: string | undefined): boolean {
  const normalized = value?.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "on";
}

function isSeaRuntime(): boolean {
  const getBuiltinModule = process.getBuiltinModule as ((id: "node:sea") => { isSea(): boolean }) | undefined;
  try {
    return getBuiltinModule?.("node:sea").isSea() === true;
  } catch {
    return false;
  }
}

/** This CLI started again as the keeper: the SEA binary, or Node with the CLI's entry script. */
function selfKeeperCommand(): { file: string; args: string[] } {
  if (isSeaRuntime() || !process.argv[1]) return { file: process.execPath, args: ["engine", "__keeper"] };
  return { file: process.execPath, args: [process.argv[1], "engine", "__keeper"] };
}

function parseStatus(value: unknown): OrvletEngineStatus | undefined {
  const parsed = orvletEngineStatusSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

async function withControl<T>(
  context: EngineDaemonContext,
  folder: string,
  action: (control: ProviderHostControl) => Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; code: number }> {
  const found = await findRunningProviderHost(folder);
  if (found.kind === "unsafe") context.stderr.write(`Ignored an unsafe daemon record: ${found.reason}\n`);
  if (found.kind !== "running") {
    context.stderr.write("The Orvlet Engine daemon is not running. Start it with: orvlet engine up\n");
    return { ok: false, code: 3 };
  }
  const control = await connectProviderHostControl({ socketPath: found.record.socketPath, token: found.record.token });
  try {
    return { ok: true, value: await action(control) };
  } finally {
    control.close();
  }
}

async function startDaemon(context: EngineDaemonContext, parsed: Parsed, folder: string, home: string): Promise<number> {
  const write = (text: string) => context.stdout.write(text);
  const found = await findRunningProviderHost(folder);
  if (found.kind === "running") {
    const result = await withControl(context, folder, async (control) => ({
      info: control.info,
      status: parseStatus(await control.request("status", undefined, 5_000).catch(() => undefined)),
    }));
    if (!result.ok) return result.code;
    if (parsed.json) write(`${JSON.stringify({ running: true, alreadyRunning: true, ...result.value })}\n`);
    else write(`The Orvlet Engine daemon is already running.\n${formatDaemonStatus(result.value.info, result.value.status).join("\n")}\n`);
    return 0;
  }
  if (orvletEngineDisabled(context.env)) {
    context.stderr.write("The Orvlet Engine is turned off (ORVLET_DISABLE_ORVLET_ENGINE).\n");
    return 1;
  }
  const candidates = engineCandidates(context.env, context, parsed);
  let executablePath: string | undefined;
  for (const candidate of candidates) {
    if (await isExecutable(candidate)) {
      executablePath = candidate;
      break;
    }
  }
  if (!executablePath) {
    context.stderr.write(
      `No Orvlet Engine executable found. Looked at:\n${candidates.map((path) => `  ${path}`).join("\n")}\nInstall Orvlet or name the engine with --engine PATH.\n`,
    );
    return 1;
  }
  const settings = readDesktopSettings(home);
  const dataRoot = resolveDesktopDataRoot(context.env, home, settings);
  const config: ProviderHostKeeperConfig = {
    folder,
    executablePath,
    engineToken: randomBytes(32).toString("hex"),
    attachToken: randomBytes(32).toString("hex"),
    engineOptions: buildOrvletEngineOptions(settings as OrvletEngineOptionSettings, dataRoot, home) as Record<string, unknown>,
    idleMinutes: parsed.idleMinutes ?? DEFAULT_DAEMON_IDLE_MINUTES,
    origin: "cli",
  };
  const command = context.keeperCommand ?? selfKeeperCommand();
  // Detached in its own session: closing this terminal does not end the daemon.
  const keeper = spawn(command.file, command.args, { detached: true, env: context.env, stdio: ["pipe", "pipe", "ignore"] });
  const listening = await new Promise<{ ok: true } | { ok: false; message: string }>((resolve) => {
    let buffer = "";
    const timer = setTimeout(() => {
      keeper.kill("SIGTERM");
      resolve({ ok: false, message: "The engine daemon did not start within 30 seconds." });
    }, 30_000);
    keeper.stdout.setEncoding("utf8");
    keeper.stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      clearTimeout(timer);
      try {
        const message = JSON.parse(buffer.slice(0, newline)) as { type?: string; message?: string };
        resolve(message.type === "listening" ? { ok: true } : { ok: false, message: message.message ?? "unknown error" });
      } catch {
        resolve({ ok: false, message: "The engine daemon answered something unexpected." });
      }
    });
    keeper.once("exit", (code) => {
      clearTimeout(timer);
      resolve({ ok: false, message: `The engine daemon exited (code ${code ?? "none"}).` });
    });
    keeper.once("error", (error) => {
      clearTimeout(timer);
      resolve({ ok: false, message: error.message });
    });
    keeper.stdin.on("error", () => undefined);
    keeper.stdin.end(`${JSON.stringify(config)}\n`);
  });
  keeper.stdout.destroy();
  keeper.unref();
  if (!listening.ok) {
    context.stderr.write(`Could not start the Orvlet Engine daemon: ${listening.message}\n`);
    return 1;
  }
  const result = await withControl(context, folder, async (control) => {
    const status = parseStatus(await control.request("status", undefined, 5_000).catch(() => undefined));
    // A scripted/background start with no model named resumes the last picked model when its files
    // still match the pinned revision (row 2281). It never downloads.
    const resume = await resumeLastPickedModel(folder, control);
    return { info: control.info, status: resume.status ?? status, resume };
  });
  if (!result.ok) return result.code;
  if (parsed.json) {
    write(`${JSON.stringify({ running: true, alreadyRunning: false, ...result.value })}\n`);
    return 0;
  }
  write("Started the Orvlet Engine daemon.\n");
  if (result.value.resume.state === "resumed") {
    write(`${result.value.resume.message}\n`);
    write(`Serving on http://127.0.0.1:${result.value.info.engine.port}.\n`);
  } else if (result.value.resume.message) {
    write(`${result.value.resume.message}\n`);
  }
  write(`${formatDaemonStatus(result.value.info, result.value.status).join("\n")}\n`);
  return 0;
}

async function waitUntil(check: () => boolean | Promise<boolean>, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return check();
}

async function stopDaemon(context: EngineDaemonContext, parsed: Parsed, folder: string): Promise<number> {
  const found = await findRunningProviderHost(folder);
  if (found.kind !== "running") {
    if (parsed.json) context.stdout.write(`${JSON.stringify({ running: false, stopped: false })}\n`);
    else context.stdout.write("The Orvlet Engine daemon is not running.\n");
    return 0;
  }
  const { record } = found;
  try {
    const control = await connectProviderHostControl({ socketPath: record.socketPath, token: record.token, timeoutMs: 3_000 });
    control.shutdown();
    let downWait: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([control.closed, new Promise((resolve) => (downWait = setTimeout(resolve, DOWN_WAIT_MS)))]);
    clearTimeout(downWait);
    control.close();
  } catch {
    // A keeper that does not answer is signalled, but only when it really is a keeper.
    if (processIsAlive(record.keeperPid) && (await isProviderHostKeeperProcess(record.keeperPid))) {
      try {
        process.kill(record.keeperPid, "SIGTERM");
      } catch {
        // Already gone.
      }
    }
  }
  const ended = await waitUntil(() => !processIsAlive(record.keeperPid) && !processIsAlive(record.enginePid), DOWN_WAIT_MS);
  if (ended) await removeProviderHostRecord(folder).catch(() => undefined);
  if (parsed.json) context.stdout.write(`${JSON.stringify({ running: !ended, stopped: ended })}\n`);
  else context.stdout.write(ended ? "Stopped the Orvlet Engine daemon.\n" : "The Orvlet Engine daemon is still stopping.\n");
  return ended ? 0 : 1;
}

export async function runEngineDaemonCommand(context: EngineDaemonContext): Promise<number> {
  const parsed = parseEngineDaemonArgs(context.argv);
  if ("error" in parsed) {
    context.stderr.write(`${parsed.error}\n\n${ENGINE_DAEMON_USAGE}`);
    return 2;
  }
  const home = resolveDesktopHome(context.env);
  const folder = providerHostFolderForHome(home);
  const out = (value: unknown, text: string) => context.stdout.write(parsed.json ? `${JSON.stringify(value)}\n` : `${text}\n`);
  const models: ModelCommandContext = {
    parsed,
    stdin: context.stdin ?? process.stdin,
    stdout: context.stdout,
    stderr: context.stderr,
    folder,
    home,
    env: context.env,
    withControl: (action) => withControl(context, folder, action),
    readSettings: () => readDesktopSettings(home),
    dataRoot: (settings) => resolveDesktopDataRoot(context.env, home, settings),
  };
  try {
    switch (parsed.command) {
      case "__keeper": {
        const { runProviderHostKeeperProgram } = await import("@orvlet/shared/provider-host-keeper-program");
        return await runProviderHostKeeperProgram();
      }
      case "up":
      case "start":
        return await startDaemon(context, parsed, folder, home);
      case "down":
      case "stop":
        return await stopDaemon(context, parsed, folder);
      case "ps":
        return await runPs(models);
      case "load":
        return await runLoad(models);
      case "import":
        return await runImport(models);
      case "chat":
        return await runChatCommand(models);
      case "ask":
      case "classify":
      case "score":
        return await runDecisionCommand(models);
      case "app-bench":
        return await runAppBenchCommand(models);
      case "status": {
        const result = await withControl(context, folder, async (control) => ({
          info: control.info,
          status: parseStatus(await control.request("status", undefined, 5_000)),
        }));
        if (!result.ok) {
          if (parsed.json) context.stdout.write(`${JSON.stringify({ running: false })}\n`);
          return result.code;
        }
        const { info, status } = result.value;
        out({ running: true, info, status: status ?? null }, formatDaemonStatus(info, status).join("\n"));
        return 0;
      }
      case "ls":
      case "models": {
        const result = await withControl(context, folder, async (control) => {
          const status = parseStatus(await control.request("status", undefined, 5_000).catch(() => undefined));
          const models = orvletEngineModelSchema.array().safeParse(await control.request("listModels", { refresh: parsed.refresh }, 120_000));
          if (!models.success) throw new Error("The engine returned a model list this CLI cannot read.");
          return { models: models.data, loaded: status?.model?.id };
        });
        if (!result.ok) return result.code;
        const { models, loaded } = result.value;
        out(
          { models, loaded: loaded ?? null },
          models.length === 0
            ? "The engine found no models on this Mac. Add models in Orvlet → Settings → Model library."
            : models.map((model) => modelLine(model, loaded)).join("\n"),
        );
        return 0;
      }
      case "unload": {
        const result = await withControl(context, folder, async (control) => parseStatus(await control.request("unload", undefined, 60_000)));
        if (!result.ok) return result.code;
        out({ status: result.value ?? null }, "Unloaded the model.");
        return 0;
      }
      default:
        context.stderr.write(ENGINE_DAEMON_USAGE);
        return 2;
    }
  } catch (error: unknown) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

/** Shared installed-engine discovery for local voice input and one-shot tools. */
export function defaultEngineExecutableCandidates(env: NodeJS.ProcessEnv, defaults?: readonly string[]): string[] {
  return engineExecutableCandidates(env, undefined, defaults);
}

/** The user's engine-disable setting applies to every CLI engine start. */
export function orvletEngineDisabled(env: NodeJS.ProcessEnv): boolean {
  return isTruthy(env.ORVLET_DISABLE_ORVLET_ENGINE);
}
