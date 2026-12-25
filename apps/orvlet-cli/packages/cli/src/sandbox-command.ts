import { spawn } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import { constants } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { buildExecutionEnv } from "@orvlet/adapters/exec";
import { CommandSandboxSettingsStore } from "@orvlet/adapters/sandbox";
import {
  prepareSandboxedSpawn,
  privateTemporaryEnv,
  type CommandSandboxWrapInput,
  type SandboxedSpawn,
} from "@orvlet/shared/command-sandbox-spawn";
import type { CommandSandboxEnforcement } from "@orvlet/shared/command-sandbox";
import {
  attachParentDeathWatchdog,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";

const USAGE = `Usage: orvlet sandbox [--cwd <dir>] [--mode read-only|workspace-write] [--network off|on] [--private-tmp <dir>] [--hide <path>]... -- <executable> [args...]
       orvlet sandbox env <command> ...   (portable sandbox environments; see orvlet sandbox env --help)

Defaults: read-only, network off. Requires macOS sandbox-exec or Linux bubblewrap.
Arguments after -- are literal. For shell syntax, use -- /bin/sh -c '<command>'.
Reads are unrestricted except --hide paths; workspace-write also permits the standard temporary and
tool-cache paths, or only the --private-tmp folder in their place.
The command fails if sandboxing is unavailable and never retries without the sandbox.
`;

/** At most this many --hide paths. */
export const SANDBOX_MAX_HIDDEN_PATHS = 64;

export interface SandboxCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream;
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: () => string;
}

interface SandboxCapability {
  enforcement: CommandSandboxEnforcement;
  bubblewrapPath?: string;
}

interface SandboxCommandDependencies {
  detect: (env: NodeJS.ProcessEnv) => Promise<SandboxCapability>;
  prepare: (input: CommandSandboxWrapInput) => Promise<SandboxedSpawn>;
}

interface ParsedSandboxCommand {
  mode: "read-only" | "workspace-write";
  network: "off" | "on";
  cwd?: string;
  /** Replaces the shared temporary folders and home tool caches (specs/cli-sandbox.md). */
  privateTmp?: string;
  /** Paths the command can neither read nor write. */
  hide: string[];
  command: string[];
}

const SANDBOX_FLAGS = new Set(["--cwd", "--mode", "--network", "--private-tmp", "--hide"]);

export function parseSandboxCommand(
  argv: readonly string[],
): ParsedSandboxCommand | { help: true } | { error: string } {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h")) return { help: true };
  const result: ParsedSandboxCommand = { mode: "read-only", network: "off", hide: [], command: [] };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--") {
      result.command = argv.slice(index + 1);
      return result.command[0]?.length
        ? result
        : { error: "An executable is required after `sandbox --`." };
    }
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    if (!SANDBOX_FLAGS.has(flag)) {
      return { error: `Unknown sandbox option: ${arg}. Use -- before the executable.` };
    }
    const value = equals < 0 ? argv[++index] : arg.slice(equals + 1);
    if (!value || value.startsWith("--")) return { error: `${flag} requires a value.` };
    if (flag === "--cwd") result.cwd = value;
    if (flag === "--private-tmp") {
      if (!isAbsolute(value)) return { error: "--private-tmp must be an absolute folder." };
      result.privateTmp = value;
    }
    if (flag === "--hide") {
      if (!isAbsolute(value)) return { error: "--hide must be an absolute path." };
      if (result.hide.length >= SANDBOX_MAX_HIDDEN_PATHS) return { error: `At most ${SANDBOX_MAX_HIDDEN_PATHS} --hide paths.` };
      result.hide.push(value);
    }
    if (flag === "--mode") {
      if (value !== "read-only" && value !== "workspace-write") {
        return { error: "--mode must be read-only or workspace-write." };
      }
      result.mode = value;
    }
    if (flag === "--network") {
      if (value !== "off" && value !== "on") {
        return { error: "--network must be off or on." };
      }
      result.network = value;
    }
  }
  return { error: "Use -- before the executable to run in the sandbox." };
}

const defaultDependencies: SandboxCommandDependencies = {
  async detect(env) {
    const store = new CommandSandboxSettingsStore({ env });
    return {
      enforcement: await store.detectEnforcement(),
      bubblewrapPath: await store.getBubblewrapPath(),
    };
  },
  prepare: prepareSandboxedSpawn,
};

export async function runSandboxCommand(
  context: SandboxCommandContext,
  dependencies: SandboxCommandDependencies = defaultDependencies,
): Promise<number> {
  if (context.argv[0] === "env") {
    // Portable sandbox environments (specs/portable-sandbox-environments.md).
    const { runSandboxEnvCommand } = await import("./sandbox-env/command.js");
    return runSandboxEnvCommand({ ...context, argv: context.argv.slice(1) });
  }
  const parsed = parseSandboxCommand(context.argv);
  if ("help" in parsed) {
    context.stdout.write(USAGE);
    return 0;
  }
  if ("error" in parsed) {
    context.stderr.write(`${parsed.error}\n${USAGE}`);
    return 1;
  }
  try {
    const cwd = await realpath(resolve(context.cwd(), parsed.cwd ?? "."));
    if (!(await stat(cwd)).isDirectory()) throw new Error("--cwd must point to a directory.");
    const privateTmp = parsed.privateTmp ? await requirePrivateFolder(parsed.privateTmp) : undefined;
    for (const path of parsed.hide) {
      const real = await realpathOfNearest(path);
      const rel = relative(cwd, real);
      if (rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) {
        throw new Error(`--hide ${path} is inside the working directory.`);
      }
    }
    const capability = await dependencies.detect(context.env);
    if (capability.enforcement === "none") {
      context.stderr.write(
        "Sandbox unavailable: this command requires macOS sandbox-exec or Linux bubblewrap. Nothing was run.\n",
      );
      return 1;
    }
    const sandbox = await dependencies.prepare({
      ...capability,
      enforcement: capability.enforcement,
      mode: parsed.mode,
      network: parsed.network,
      workspaceRoot: cwd,
      ...(privateTmp ? { privateTemporaryRoot: privateTmp } : {}),
      ...(parsed.hide.length > 0 ? { hiddenPaths: parsed.hide } : {}),
    });
    // Seatbelt's shared prefix has no terminator. A dash-prefixed executable must never become
    // another sandbox-exec option; bubblewrap already includes its terminator in the prefix.
    if (capability.enforcement === "seatbelt") sandbox.prefixArgs.push("--");
    const env = buildExecutionEnv(
      { set: { ORVLET_COMMAND_SANDBOX: parsed.mode, ...privateTemporaryEnv(privateTmp) } },
      { processEnv: context.env },
    );
    return await spawnSandboxCommand(context, sandbox, parsed.command, cwd, env);
  } catch (error) {
    context.stderr.write(
      `Could not run sandbox command: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
}

/** The real path of `path`, or of its nearest existing ancestor with the rest appended. */
async function realpathOfNearest(path: string): Promise<string> {
  const absolute = resolve(path);
  const real = await realpath(absolute).catch(() => null);
  if (real) return real;
  const parent = dirname(absolute);
  return parent === absolute ? absolute : join(await realpathOfNearest(parent), basename(absolute));
}

/** An existing folder of this user that no one else can write (a scratch folder, not a shared one). */
async function requirePrivateFolder(path: string): Promise<string> {
  const real = await realpath(path).catch(() => {
    throw new Error(`--private-tmp ${path} does not exist.`);
  });
  const info = await stat(real);
  if (!info.isDirectory()) throw new Error("--private-tmp must be a folder.");
  if (typeof process.getuid === "function" && info.uid !== process.getuid()) throw new Error("--private-tmp must be your own folder.");
  if ((info.mode & 0o022) !== 0) throw new Error("--private-tmp must not be writable by others.");
  return real;
}

function streamDescriptor(stream: NodeJS.ReadableStream | NodeJS.WritableStream): number | "pipe" {
  const fd = (stream as { fd?: number }).fd;
  return typeof fd === "number" && Number.isInteger(fd) && fd >= 0 ? fd : "pipe";
}

async function spawnSandboxCommand(
  context: SandboxCommandContext,
  sandbox: SandboxedSpawn,
  command: readonly string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<number> {
  const wrapped = wrapWithParentDeathWatchdog(sandbox.file, [...sandbox.prefixArgs, ...command]);
  const child = spawn(wrapped.file, [...wrapped.args], {
    cwd,
    env,
    detached: true,
    shell: false,
    stdio: [
      streamDescriptor(context.stdin),
      streamDescriptor(context.stdout),
      streamDescriptor(context.stderr),
      "pipe",
    ],
  });
  attachParentDeathWatchdog(child);
  if (child.stdin) {
    child.stdin.on("error", () => {
      // A child may exit without reading all input; its exit status remains authoritative.
    });
    context.stdin.pipe(child.stdin);
  }
  child.stdout?.pipe(context.stdout, { end: false });
  child.stderr?.pipe(context.stderr, { end: false });

  const forward = (signal: NodeJS.Signals) => {
    if (child.pid) {
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The child group may already have exited.
      }
    }
  };
  const onInterrupt = () => forward("SIGINT");
  const onTerminate = () => forward("SIGTERM");
  const onHangup = () => forward("SIGHUP");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  process.on("SIGHUP", onHangup);
  try {
    return await new Promise<number>((resolveExit, reject) => {
      child.once("error", reject);
      child.once("close", (code, signal) => {
        resolveExit(code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1));
      });
    });
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
    process.off("SIGHUP", onHangup);
    if (child.stdin) {
      context.stdin.unpipe(child.stdin);
      context.stdin.pause();
    }
    (child.stdio[3] as { destroy(): void } | null)?.destroy();
  }
}
