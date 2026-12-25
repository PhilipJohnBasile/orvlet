// Runs a recipe's success check inside the command sandbox (specs/recipes.md, "Success check").
// The wrapper is the one the agent's Bash tool uses; a check never runs unconfined.
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import {
  isSandboxedCommandMode,
  type CommandSandboxNetwork,
  type CommandSandboxSettingsView,
} from "@orvlet/shared/command-sandbox";
import { prepareSandboxedSpawn } from "@orvlet/shared/command-sandbox-spawn";
import {
  shouldSpawnInDetachedProcessGroup,
  terminateProcessTree,
} from "#src/process/processTreeTerminator.js";
import { resolveEnvironmentShell } from "#src/environments/environmentProcessRunner.js";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";

const MAX_OUTPUT_CHARS = 1024 * 1024;

export interface CheckSandbox {
  enforcement: "seatbelt" | "bubblewrap";
  mode: "read-only" | "workspace-write";
  network: CommandSandboxNetwork;
  extraWritableRoots?: string[];
  bubblewrapPath?: string;
  /** "Workspace write · network off" */
  label: string;
}

export type CheckSandboxResolution = { ok: true; sandbox: CheckSandbox } | { ok: false; reason: string };

async function findOnPath(name: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir || !isAbsolute(dir)) continue;
    const candidate = join(dir, name);
    if (await access(candidate, constants.X_OK).then(() => true, () => false)) return candidate;
  }
  return undefined;
}

/**
 * The project's sandboxed mode when it has one; otherwise Workspace write with network off.
 * Refuses (never downgrades to no sandbox) when the settings are invalid or nothing can enforce it.
 */
export async function resolveCheckSandbox(
  view: CommandSandboxSettingsView,
  env: NodeJS.ProcessEnv = process.env,
): Promise<CheckSandboxResolution> {
  if (view.error) {
    return { ok: false, reason: `The command sandbox settings are invalid (${view.error}), so the check was not run.` };
  }
  if (view.enforcement === "none") {
    return { ok: false, reason: "The command sandbox is not available on this system, so the check was not run." };
  }
  const policy = view.effective.policy;
  const sandboxed = isSandboxedCommandMode(policy.mode);
  const mode = sandboxed ? (policy.mode as CheckSandbox["mode"]) : "workspace-write";
  // Only the agent's Bash tool has the allowlist proxy; a check treats `allowlist` as `off`.
  const network: CommandSandboxNetwork = sandboxed && policy.network === "on" ? "on" : "off";
  const bubblewrapPath = view.enforcement === "bubblewrap" ? await findOnPath("bwrap", env) : undefined;
  if (view.enforcement === "bubblewrap" && !bubblewrapPath) {
    return { ok: false, reason: "bubblewrap (bwrap) was not found on PATH, so the check was not run." };
  }
  return {
    ok: true,
    sandbox: {
      enforcement: view.enforcement,
      mode,
      network,
      ...(sandboxed && policy.extraWritableRoots?.length ? { extraWritableRoots: [...policy.extraWritableRoots] } : {}),
      ...(bubblewrapPath ? { bubblewrapPath } : {}),
      label: `${mode === "read-only" ? "Read only" : "Workspace write"} · network ${network}`,
    },
  };
}

export interface SuccessCheckRequest {
  command: string;
  cwd: string;
  timeoutMs: number;
  sandbox: CheckSandbox;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}

export interface SuccessCheckResult {
  exitCode: number | null;
  timedOut: boolean;
  output: string;
  /** Actual streams and launch paths; older injected check ports may not supply them. */
  stdout?: string;
  stderr?: string;
  outputTruncated?: boolean;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
  tool?: { shellPath: string; launchPath: string };
}

export type SuccessCheckRunner = (request: SuccessCheckRequest) => Promise<SuccessCheckResult>;

/** Spawns `$SHELL -c <command>` inside the sandbox; resolves when the process tree exits. */
export const runSuccessCheck: SuccessCheckRunner = async (request) => {
  request.signal?.throwIfAborted();
  const baseEnv = request.env ?? process.env;
  const shell = resolveEnvironmentShell(request.command, baseEnv);
  const wrapped = await prepareSandboxedSpawn({
    enforcement: request.sandbox.enforcement,
    ...(request.sandbox.bubblewrapPath ? { bubblewrapPath: request.sandbox.bubblewrapPath } : {}),
    mode: request.sandbox.mode,
    network: request.sandbox.network,
    workspaceRoot: request.cwd,
    ...(request.sandbox.extraWritableRoots ? { extraWritableRoots: request.sandbox.extraWritableRoots } : {}),
  });
  request.signal?.throwIfAborted();
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    ORVLET_RECIPE_CHECK: "1",
    ORVLET_COMMAND_SANDBOX: request.sandbox.mode,
  };
  return await new Promise<SuccessCheckResult>((resolve, reject) => {
    let output = "";
    let stdout = "";
    let stderr = "";
    let outputTruncated = false;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let settled = false;
    const detached = shouldSpawnInDetachedProcessGroup();
    // A check must not outlive the Host: the watchdog ends its process group when the Host dies
    // without stopping it (specs/process-lifecycle.md).
    const launch = detached
      ? wrapWithParentDeathWatchdog(wrapped.file, [...wrapped.prefixArgs, shell.file, ...shell.args], {
          platform: process.platform,
        })
      : { file: wrapped.file, args: [...wrapped.prefixArgs, shell.file, ...shell.args], wrapped: false };
    const child = spawn(launch.file, [...launch.args], {
      cwd: request.cwd,
      env,
      stdio: (launch.wrapped
        ? withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"])
        : ["ignore", "pipe", "pipe"]) as ["ignore", "pipe", "pipe"],
      detached,
      windowsHide: true,
    });
    if (launch.wrapped) attachParentDeathWatchdog(child);
    const append = (text: string) => {
      output += text;
      if (output.length > MAX_OUTPUT_CHARS) { outputTruncated = true; output = output.slice(-MAX_OUTPUT_CHARS); }
    };
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (text: string) => {
      append(text);
      stdout += text;
      if (stdout.length > MAX_OUTPUT_CHARS) { stdoutTruncated = true; stdout = stdout.slice(-MAX_OUTPUT_CHARS); }
    });
    child.stderr?.on("data", (text: string) => {
      append(text);
      stderr += text;
      if (stderr.length > MAX_OUTPUT_CHARS) { stderrTruncated = true; stderr = stderr.slice(-MAX_OUTPUT_CHARS); }
    });
    // SIGTERM to the process group, SIGKILL after the terminator's grace period.
    const stop = () => terminateProcessTree(child);
    const timer = setTimeout(() => {
      timedOut = true;
      stop();
    }, request.timeoutMs);
    timer.unref?.();
    const onAbort = () => stop();
    request.signal?.addEventListener("abort", onAbort, { once: true });
    // Stop may have come while the sandbox was being prepared, before this listener existed.
    if (request.signal?.aborted) stop();
    const finish = (result: SuccessCheckResult | Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      if (result instanceof Error) reject(result);
      else resolve(result);
    };
    child.once("error", (error) => finish(new Error(`The check could not start: ${error.message}`)));
    child.once("close", (code) => finish({
      exitCode: timedOut ? null : code, timedOut, output, stdout, stderr,
      outputTruncated, stdoutTruncated, stderrTruncated,
      tool: { shellPath: shell.file, launchPath: launch.file },
    }));
  });
};

/** Shell words that are not programs on PATH. */
const SHELL_BUILTINS = new Set([
  ".", ":", "[", "[[", "alias", "bg", "break", "builtin", "cd", "command", "continue", "echo", "eval", "exec", "exit", "export",
  "false", "fg", "for", "function", "if", "jobs", "local", "printf", "pwd", "read", "readonly", "return", "set", "shift", "source",
  "test", "then", "time", "trap", "true", "type", "typeset", "ulimit", "umask", "unalias", "unset", "until", "wait", "while", "{", "(", "!",
]);

/**
 * The programs a one-line check would start, one per simple command (`a && b | c`), after leading
 * `VAR=value` assignments and `env`. Quoted words are kept whole. Shell syntax this cannot read
 * (subshells, `$(…)`, redirection-only commands) yields no program for that segment.
 */
export function checkCommandPrograms(command: string): string[] {
  const programs: string[] = [];
  for (const segment of command.split(/&&|\|\||[;|]/u)) {
    const words = segment.trim().match(/"[^"]*"|'[^']*'|\S+/gu) ?? [];
    let index = 0;
    while (index < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[index]!)) index += 1;
    if (words[index] === "env") {
      index += 1;
      while (index < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/u.test(words[index]!) || words[index]!.startsWith("-"))) index += 1;
    }
    const word = words[index]?.replace(/^["']|["']$/gu, "");
    if (!word || SHELL_BUILTINS.has(word) || /[$`(){}<>*?]/u.test(word)) continue;
    programs.push(word);
  }
  return [...new Set(programs)];
}

/**
 * Programs of `command` that cannot be found: a name with a `/` relative to `cwd` (or absolute) that
 * is not an executable file, or a bare name on no directory of PATH. Used to report a check as
 * unjudged when its toolchain is missing (specs/multi-agent-commands.md, "/boost").
 */
export async function missingCheckPrograms(command: string, cwd: string, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const missing: string[] = [];
  for (const program of checkCommandPrograms(command)) {
    if (program.includes("/")) {
      const path = isAbsolute(program) ? program : join(cwd, program);
      if (!(await access(path, constants.X_OK).then(() => true, () => false))) missing.push(program);
      continue;
    }
    if (!(await findOnPath(program, env))) missing.push(program);
  }
  return missing;
}
