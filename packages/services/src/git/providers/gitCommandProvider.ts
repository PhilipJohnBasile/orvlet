import { spawn, type ChildProcess } from "node:child_process";
import { open, type FileHandle } from "node:fs/promises";
import {
  execGitFile,
  inspectHardenedGitRepository,
  isReadOnlyGitCommand,
  prepareHardenedGit,
  resolveHardenedGitBinary,
  runHardenedGit,
  type GitExec,
  type HardenedGitOptions,
  type HardenedGitRunOptions,
  type GitRepositoryTrustInspection,
  type GitRepositoryTrustTarget,
  type GitTrust,
} from "@orvlet/shared/node/hardened-git";
import { DEFAULT_GIT_COMMAND_TIMEOUT_MS, DEFAULT_GIT_OUTPUT_BYTES } from "../config.js";
import { currentGitRepositoryTrustResolver } from "../repositoryTrustRegistry.js";
import { currentGitWorkspace } from "../gitWorkspaceContext.js";
import { guardedGitSpawn } from "./gitPrivateStateGuard.js";
import {
  createGitEnvironmentProvider,
  type GitEnvironmentProvider,
} from "./gitEnvironmentProvider.js";

export interface GitCommandExecutionOptions {
  cwd: string;
  args: string[];
  timeoutMs?: number;
  maxOutputBytes?: number;
  /** A Host-owned file for raw patch bytes. In this mode stdout is empty and stderr remains bounded. */
  stdoutFile?: FileHandle;
  env?: NodeJS.ProcessEnv;
  /**
   * Hardening level (specs/git-hardening.md). `read` (the default) for automatic and background
   * reads, `internal-write` for Orvlet-owned plumbing, `user-action` for explicit user mutations.
   */
  trust?: GitTrust;
  /** `user-action`: the workspace whose repository trust decision applies (defaults to `cwd`). */
  workspace?: GitRepositoryTrustTarget;
}

export interface GitCommandExecutionResult {
  binaryPath: string;
  cwd: string;
  args: string[];
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  timedOut: boolean;
  timeoutMs?: number;
  timeoutElapsedMs?: number;
  timeoutCloseDelayMs?: number;
  forceKillAttempted?: boolean;
  orphaned?: boolean;
  outputTruncated: boolean;
}

export interface GitCommandProvider {
  resolveGitBinary(): Promise<string | null>;
  run(options: GitCommandExecutionOptions): Promise<GitCommandExecutionResult>;
}

/** Keep --output forbidden. Only the Host opens the patch file, never Git or a renderer request. */
export async function writeGitPatch(
  path: string,
  run: (output: FileHandle) => Promise<GitCommandExecutionResult>,
): Promise<GitCommandExecutionResult> {
  const output = await open(path, "wx", 0o600);
  try {
    return await run(output);
  } finally {
    await output.close();
  }
}

const DEFAULT_TIMEOUT_KILL_GRACE_MS = 2_000;
const DEFAULT_TIMEOUT_FORCE_KILL_GRACE_MS = 2_000;

function wait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function forceKillChildProcess(child: ChildProcess): void {
  child.kill("SIGKILL");
}

/** Runs the hardening's own probes (configuration scan, version) under the private-state guard. */
const guardedExec: GitExec = async (file, args, options) => {
  const launch = await guardedGitSpawn(file, args);
  return await execGitFile(launch.file, launch.args, options);
};

const trustEnvironment = createGitEnvironmentProvider();

/**
 * The workspace a user action's trust decision belongs to: the call's own workspace, with the
 * identity of the Git service request it runs for (gitWorkspaceContext.ts).
 */
function workspaceOf(command: Pick<GitCommandExecutionOptions, "workspace">): GitRepositoryTrustTarget | undefined {
  const request = currentGitWorkspace();
  const workspacePath = command.workspace?.workspacePath ?? request?.workspacePath;
  if (!workspacePath) return undefined;
  const workspaceIdentity = command.workspace?.workspaceIdentity ?? request?.workspaceIdentity;
  return workspaceIdentity ? { workspacePath, workspaceIdentity } : { workspacePath };
}


/** What a user action in `cwd` would run (specs/git-hardening.md); probes run under the guard. */
export async function inspectGitRepositoryTrust(cwd: string): Promise<GitRepositoryTrustInspection> {
  const gitBinary = await trustEnvironment.resolveGitBinary();
  if (!gitBinary) throw new Error("Git binary is not available");
  return await inspectHardenedGitRepository(cwd, {
    env: trustEnvironment.createCommandEnv(),
    exec: guardedExec,
    gitBinary,
  });
}

/**
 * Trust of one command of a user-initiated operation: `read` when the command only reads,
 * `user-action` otherwise (specs/git-hardening.md). The decision key is `workspacePath` when given,
 * else the command's working directory.
 */
export function userInitiatedTrust(
  args: readonly string[],
  workspacePath?: string,
): Pick<GitCommandExecutionOptions, "trust" | "workspace"> {
  if (isReadOnlyGitCommand(args)) return { trust: "read" };
  return workspacePath ? { trust: "user-action", workspace: { workspacePath } } : { trust: "user-action" };
}

/**
 * One hardened Git call outside a provider (standard input, byte output), under the private-state
 * guard like every desktop Git (specs/git-hardening.md).
 */
export async function runGuardedGit(cwd: string, args: readonly string[], options: HardenedGitRunOptions) {
  const gitBinary = options.gitBinary ?? (await resolveHardenedGitBinary());
  if (!gitBinary) throw new Error("Git binary is not available");
  const resolver = currentGitRepositoryTrustResolver();
  return await runHardenedGit(cwd, args, {
    baseEnv: trustEnvironment.createCommandEnv(),
    ...(resolver ? { trustResolver: resolver } : {}),
    ...(workspaceOf(options) ? { workspace: workspaceOf(options)! } : {}),
    ...options,
    gitBinary,
    exec: guardedExec,
    wrap: (file, planned) => guardedGitSpawn(file, planned),
  });
}

/** The prepared hardened command wrapped in the guard, for callers that stream (clone). */
export async function prepareGuardedGit(cwd: string, args: readonly string[], options: HardenedGitOptions) {
  const gitBinary = options.gitBinary ?? (await resolveHardenedGitBinary());
  if (!gitBinary) throw new Error("Git binary is not available");
  const resolver = currentGitRepositoryTrustResolver();
  const prepared = await prepareHardenedGit(cwd, args, {
    baseEnv: trustEnvironment.createCommandEnv(),
    ...(resolver ? { trustResolver: resolver } : {}),
    ...(workspaceOf(options) ? { workspace: workspaceOf(options)! } : {}),
    ...options,
    gitBinary,
    exec: guardedExec,
  });
  const launch = await guardedGitSpawn(prepared.file, prepared.args);
  return { file: launch.file, args: launch.args, env: prepared.env, verify: prepared.verify };
}

export function createGitCommandProvider(options?: {
  environmentProvider?: GitEnvironmentProvider;
  timeoutKillGraceMs?: number;
  timeoutForceKillGraceMs?: number;
}): GitCommandProvider {
  const environmentProvider = options?.environmentProvider ?? createGitEnvironmentProvider();
  const timeoutKillGraceMs = options?.timeoutKillGraceMs ?? DEFAULT_TIMEOUT_KILL_GRACE_MS;
  const timeoutForceKillGraceMs =
    options?.timeoutForceKillGraceMs ?? DEFAULT_TIMEOUT_FORCE_KILL_GRACE_MS;

  return {
    async resolveGitBinary(): Promise<string | null> {
      return await environmentProvider.resolveGitBinary();
    },

    async run(command: GitCommandExecutionOptions): Promise<GitCommandExecutionResult> {
      const gitBinary = await environmentProvider.resolveGitBinary();
      if (!gitBinary) {
        throw new Error("Git binary is not available");
      }
      const binaryPath = gitBinary;

      const timeoutMs = command.timeoutMs ?? DEFAULT_GIT_COMMAND_TIMEOUT_MS;
      const maxOutputBytes = command.maxOutputBytes ?? DEFAULT_GIT_OUTPUT_BYTES;
      // Hardened arguments and environment (specs/git-hardening.md); the configuration scan and the
      // version probe run under the same private-state guard as the command itself.
      const resolver = currentGitRepositoryTrustResolver();
      const prepared = await prepareHardenedGit(command.cwd, command.args, {
        trust: command.trust ?? "read",
        baseEnv: environmentProvider.createCommandEnv(),
        ...(command.env ? { env: command.env } : {}),
        ...(workspaceOf(command) ? { workspace: workspaceOf(command)! } : {}),
        ...(resolver ? { trustResolver: resolver } : {}),
        exec: guardedExec,
        gitBinary: binaryPath,
      });
      const env = prepared.env;
      const startedAt = Date.now();
      // Under the private-state guard on macOS, with fsmonitor off (gitPrivateStateGuard.ts).
      const launch = await guardedGitSpawn(binaryPath, prepared.args);
      // As late as possible: nothing the scan read may have changed (specs/git-hardening.md).
      await prepared.verify();

      return await new Promise<GitCommandExecutionResult>((resolve) => {
        let stdout = "";
        let stderr = "";
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let timedOut = false;
        let timeoutElapsedMs: number | undefined;
        let forceKillAttempted = false;
        let orphaned = false;
        let outputTruncated = false;
        let settled = false;

        const child = spawn(launch.file, launch.args, {
          cwd: command.cwd,
          env,
          stdio: ["ignore", command.stdoutFile?.fd ?? "pipe", "pipe"],
          windowsHide: true,
        });

        function buildResult(
          exitCode: number | null,
          signal: NodeJS.Signals | null,
        ): GitCommandExecutionResult {
          const durationMs = Date.now() - startedAt;
          return {
            binaryPath,
            cwd: command.cwd,
            args: command.args,
            stdout,
            stderr,
            exitCode,
            signal,
            durationMs,
            timedOut,
            timeoutMs,
            timeoutElapsedMs,
            timeoutCloseDelayMs:
              timedOut && timeoutElapsedMs !== undefined
                ? Math.max(durationMs - timeoutElapsedMs, 0)
                : undefined,
            forceKillAttempted,
            orphaned,
            outputTruncated,
          };
        }

        function settle(result: GitCommandExecutionResult): void {
          if (settled) {
            return;
          }
          settled = true;
          clearTimeout(timer);
          child.stdout?.off("data", appendStdoutChunk);
          child.stderr?.off("data", appendStderrChunk);
          child.removeAllListeners("error");
          child.removeAllListeners("close");
          if (result.orphaned) {
            // A Git helper/filter may keep stdout/stderr open.
            // If it is not closed before the timeout, first release this process's references to the pipeline and subprocess, so the checkpoint does not keep holding the handle open.
            child.stdout?.destroy();
            child.stderr?.destroy();
            child.unref();
          }
          resolve(result);
        }

        async function handleTimeout(): Promise<void> {
          if (settled) {
            return;
          }
          timedOut = true;
          timeoutElapsedMs = Date.now() - startedAt;
          child.kill();

          await wait(timeoutKillGraceMs);
          if (settled) {
            return;
          }

          forceKillAttempted = true;
          forceKillChildProcess(child);

          await wait(timeoutForceKillGraceMs);
          if (settled) {
            return;
          }

          orphaned = true;
          settle(buildResult(null, null));
        }

        const timer = setTimeout(() => {
          void handleTimeout();
        }, timeoutMs);

        const appendChunk = (chunk: Buffer, target: "stdout" | "stderr") => {
          if (outputTruncated) {
            return;
          }

          const byteLength = chunk.byteLength;
          const currentBytes = target === "stdout" ? stdoutBytes : stderrBytes;
          if (currentBytes + byteLength > maxOutputBytes) {
            outputTruncated = true;
            child.kill();
            return;
          }

          const text = chunk.toString("utf-8");
          if (target === "stdout") {
            stdout += text;
            stdoutBytes += byteLength;
          } else {
            stderr += text;
            stderrBytes += byteLength;
          }
        };

        const appendStdoutChunk = (chunk: Buffer) => appendChunk(chunk, "stdout");
        const appendStderrChunk = (chunk: Buffer) => appendChunk(chunk, "stderr");

        child.once("error", (error) => {
          // If cwd disappears (e.g. is deleted) or the git runtime environment goes away, spawn fails and emits an "error" event.
          // Before this rejection, some fire-and-forget calls in the chain will cause unhandled rejections,
          // To prevent Vitest from showing a whole set of timeout false reds, here everything is uniformly dropped to a "command failure result",
          // The upper layer handles this in ensureGitCommandSucceeded, preventing the exception from leaking to the process level as an uncaught rejection.
          stderr = error instanceof Error ? error.message : String(error);
          settle(buildResult(-2, null));
        });
        child.stdout?.on("data", appendStdoutChunk);
        child.stderr?.on("data", appendStderrChunk);
        child.once("close", (exitCode, signal) => {
          settle(buildResult(exitCode, signal));
        });
      });
    },
  };
}
