// Runs a check command or watcher script inside the command sandbox (specs/commit-splitting.md,
// specs/auto-commit.md, specs/automation-triggers.md "Watcher scripts"). The command is the user's,
// but the files it runs are project data an agent may have written, so it gets the same sandbox as
// the agent's own commands: the project's sandboxed mode (Workspace write when none is set), network
// only when the project's sandbox allows it. When no sandbox can be enforced the command does not
// run. The command runs in its own process group under the parent-death watchdog: at the timeout the
// group gets SIGTERM and then SIGKILL, and after the command ends the watchdog ends what is left of
// the group the same way. A process that leaves its process group (for example with setsid) can
// outlive the check; it is not tracked.
import { spawn } from "node:child_process";
import { prepareSandboxedSpawn } from "@orvlet/shared/command-sandbox-spawn";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import { VERIFY_OUTPUT_MAX_CHARS } from "@orvlet/shared";
import {
  applyShellEnvironmentSet,
  filterInheritedEnvironment,
  type ShellEnvironmentPolicy,
} from "@orvlet/shared/shell-environment";
import { shouldSpawnInDetachedProcessGroup, terminateProcessTree } from "#src/process/processTreeTerminator.js";
import { createCommandSandboxSettingsAccess } from "#src/system/commandSandboxSettings.js";
import { resolveEnvironmentShell } from "#src/environments/environmentProcessRunner.js";
import { resolveCheckSandbox, type CheckSandboxResolution } from "#src/recipes/successCheckRunner.js";

export const VERIFY_COMMAND_TIMEOUT_MS = 10 * 60_000;
const MAX_STDOUT_CHARS = 256 * 1024;

export interface SandboxWorkspace {
  workspacePath: string;
  workspaceIdentity?: string;
}

/**
 * The sandbox for a workspace's checks and the shell environment policy of the agent's commands
 * (specs/shell-environment-policy.md); tests pass their own. Without a policy the default applies:
 * everything inherited except secret-looking variables.
 */
export type CheckSandboxProvider = (
  workspace: SandboxWorkspace,
) => Promise<CheckSandboxResolution & { environment?: ShellEnvironmentPolicy }>;

export const defaultCheckSandboxProvider: CheckSandboxProvider = async (workspace) => {
  const view = await createCommandSandboxSettingsAccess().get(workspace);
  const environment = view.error ? undefined : view.effective.policy.environment;
  return { ...resolveCheckSandbox(view), ...(environment ? { environment } : {}) };
};

/** The environment of a check: the agent's shell environment policy applied to the Host's. */
export function checkEnvironment(
  base: NodeJS.ProcessEnv,
  policy: ShellEnvironmentPolicy | undefined,
): Record<string, string> {
  const env = filterInheritedEnvironment(base, policy).env;
  applyShellEnvironmentSet(env, policy);
  return env;
}

export interface VerifyCommandResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  /** Standard output, bounded. */
  stdout: string;
  /** The last VERIFY_OUTPUT_MAX_CHARS characters of standard output and error together. */
  output: string;
  /** Set when the command was not run (no sandbox available, invalid settings). */
  refused?: string;
  /** "Workspace write · network off" when it ran. */
  sandboxLabel?: string;
}

export async function runVerifyCommand(
  command: string,
  cwd: string,
  options: {
    workspace: SandboxWorkspace;
    /** The folder the sandbox lets the command write (defaults to cwd). */
    writableRoot?: string;
    sandbox?: CheckSandboxProvider;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    marker?: Record<string, string>;
  },
): Promise<VerifyCommandResult> {
  const resolution = await (options.sandbox ?? defaultCheckSandboxProvider)(options.workspace);
  if (!resolution.ok) {
    return { ok: false, exitCode: null, timedOut: false, stdout: "", output: resolution.reason, refused: resolution.reason };
  }
  const sandbox = resolution.sandbox;
  const baseEnv = options.env ?? process.env;
  const shell = resolveEnvironmentShell(command, baseEnv);
  const wrapped = await prepareSandboxedSpawn({
    enforcement: sandbox.enforcement,
    ...(sandbox.bubblewrapPath ? { bubblewrapPath: sandbox.bubblewrapPath } : {}),
    mode: sandbox.mode,
    network: sandbox.network,
    workspaceRoot: options.writableRoot ?? cwd,
    ...(sandbox.extraWritableRoots ? { extraWritableRoots: sandbox.extraWritableRoots } : {}),
  });
  const env = { ...checkEnvironment(baseEnv, resolution.environment), ...options.marker, ORVLET_COMMAND_SANDBOX: sandbox.mode };
  return await new Promise<VerifyCommandResult>((resolve) => {
    let stdout = "";
    let output = "";
    let timedOut = false;
    let settled = false;
    const detached = shouldSpawnInDetachedProcessGroup();
    const launch = detached
      ? wrapWithParentDeathWatchdog(wrapped.file, [...wrapped.prefixArgs, shell.file, ...shell.args], { platform: process.platform })
      : { file: wrapped.file, args: [...wrapped.prefixArgs, shell.file, ...shell.args], wrapped: false };
    const child = spawn(launch.file, [...launch.args], {
      cwd,
      env,
      stdio: (launch.wrapped ? withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"]) : ["ignore", "pipe", "pipe"]) as ["ignore", "pipe", "pipe"],
      detached,
      windowsHide: true,
    });
    if (launch.wrapped) attachParentDeathWatchdog(child);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (text: string) => {
      stdout = (stdout + text).slice(0, MAX_STDOUT_CHARS);
      output = (output + text).slice(-VERIFY_OUTPUT_MAX_CHARS * 2);
    });
    child.stderr?.on("data", (text: string) => {
      output = (output + text).slice(-VERIFY_OUTPUT_MAX_CHARS * 2);
    });
    const timer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child);
    }, options.timeoutMs ?? VERIFY_COMMAND_TIMEOUT_MS);
    timer.unref?.();
    const finish = (result: VerifyCommandResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.once("error", (error) =>
      finish({ ok: false, exitCode: null, timedOut: false, stdout: "", output: `The command could not start: ${error.message}` }),
    );
    child.once("close", (code) =>
      finish({
        ok: code === 0 && !timedOut,
        exitCode: timedOut ? null : code,
        timedOut,
        stdout,
        output: output.slice(-VERIFY_OUTPUT_MAX_CHARS),
        sandboxLabel: sandbox.label,
      }),
    );
  });
}
