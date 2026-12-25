import type { CredentialBrokerRule } from "@orvlet/shared/credential-broker";
import type { ShellEnvironmentPolicy } from "@orvlet/shared/shell-environment";
import type { BackgroundBashOutputResult } from "@orvlet/shared";
import type {
  CommandSandboxNetwork,
  CommandSandboxScope,
  CommandSandboxState,
} from "@orvlet/shared/command-sandbox";
import type { ProjectFoldersState } from "@orvlet/shared/project-folders";
// ============================================================
// Execution Port - subprocess execution boundary
// ============================================================

import type { ExecutionContext, TraceContext } from "../tracing/tracer.js";

export type ExecutionCommand =
  | {
      mode: "argv";
      file: string;
      args?: string[];
    }
  | {
      mode: "shell";
      command: string;
      shell?: true | string;
      /**
       * Internal Bash tool shell selection profile. This must not be exposed through hooks,
       * user config, or generic shell execution.
       */
      shellProfile?: "posix-bash";
      /**
       * Orvlet runtime-provided Bash shell selection. Current consumers must only use
       * this when shellProfile === "posix-bash"; generic shell execution must ignore it.
       */
      shellOverride?: ExecutionShellSelection;
    };

export type ExecutionShellDialect = "posix";

export type ExecutionShellSource = "auto-detected" | "user-config" | "legacy-fallback";

export interface ExecutionShellDisplay {
  /**
   * Stable provider-visible shell name. Never include absolute paths here.
   * Examples: "bash", "zsh", "system shell".
   */
  name: string;
}

export interface ExecutionShellSelection {
  /** Stable id from UI/settings or resolver-generated auto id. */
  id?: string;
  /** Human-readable diagnostic label. This can include more detail than display.name. */
  label?: string;
  /** Executable path when Orvlet resolved a concrete shell. Omitted for legacy shell fallback. */
  path?: string;
  /** Shell syntax and cwd capture wrapper semantics. */
  dialect: ExecutionShellDialect | "legacy-shell";
  /** Why this selection exists. */
  source: ExecutionShellSource;
  /** Provider-visible stable name. */
  display: ExecutionShellDisplay;
}

export type ExecutionShellOverride = ExecutionShellSelection;

export type ExecutionEnvBase = "inherit" | "empty";

export interface ExecutionEnvOverlay {
  base?: ExecutionEnvBase;
  set?: Record<string, string>;
  unset?: string[];
}

interface EmbeddedSearchCommandBackend {
  /**
   * Execution strategy for Bash-level embedded find/grep/rg. This is deliberately
   * below provider-visible policy so the runtime can swap the implementation later.
   */
  command: string;
  args?: string[];
  /**
   * Backend call: this environment variable is required. On desktop, the Electron Helper
   * orvlet.cjs must be run with ELECTRON_RUN_AS_NODE=1, otherwise it starts as an Electron child process.
   */
  env?: Record<string, string>;
}

export interface EmbeddedSearchInternalCliBackend extends EmbeddedSearchCommandBackend {
  kind: "internal-cli";
}

export interface EmbeddedSearchArgv0DispatchBackend extends EmbeddedSearchCommandBackend {
  kind: "argv0-dispatch";
}

export interface EmbeddedSearchNativeBinariesBackend {
  kind: "native-binaries";
  findCommand: string;
  grepCommand: string;
  rgCommand: string;
}

export type EmbeddedSearchBackend =
  | EmbeddedSearchInternalCliBackend
  | EmbeddedSearchArgv0DispatchBackend
  | EmbeddedSearchNativeBinariesBackend;

export interface ExecutionEmbeddedSearchPrelude {
  kind: "embedded-search";
  backend: EmbeddedSearchBackend;
  /** false: undefined at find/grep time; consistent only with the original contract's rg fallback. */
  findAndGrepEnabled?: boolean;
}

export interface ExecutionSandboxPolicy {
  enabled: boolean;
  profile?: string;
  dangerouslyDisableSandbox?: boolean;
  metadata?: Record<string, unknown>;
  /**
   * OS command sandbox to apply (specs/command-sandbox.md). Only the Bash tool sets this, and only
   * when the effective state is enforced; the adapter wraps the spawn with sandbox-exec/bwrap.
   * Absent means the command runs unconfined, as before.
   */
  enforcement?: ExecutionSandboxEnforcement;
  /**
   * Private-state guard (specs/command-sandbox.md): run this command under the deny-only Seatbelt
   * profile for Orvlet's private state when it is not otherwise sandboxed (macOS). Set by the Bash
   * and terminal tools unless the user turned the guard off for the project.
   */
  privateStateGuard?: boolean;
  /**
   * Deny-read entries of the effective policy (specs/command-sandbox.md, "Deny-read rules") and the
   * project folders their workspace-relative globs are anchored at. On macOS the adapter adds
   * Seatbelt rules that refuse reading them, sandboxed or not.
   */
  denyRead?: { entries: readonly string[]; workspaceRoots: readonly string[] };
  /**
   * Credential files a sandboxed command cannot read but receives a masked copy of (row 1809,
   * specs/command-sandbox.md, "Credential masking"). The adapter writes the copies into a private
   * folder for the run and points `ORVLET_MASKED_FILES` at them.
   */
  maskedFiles?: ReadonlyArray<{ path: string; spans?: readonly string[] }>;
}

export interface ExecutionSandboxEnforcement {
  mode: "read-only" | "workspace-write";
  network: CommandSandboxNetwork;
  workspaceRoot?: string;
  /** The project's additional folders (specs/multi-folder-projects.md), treated like the root. */
  additionalWorkspaceRoots?: readonly string[];
  extraWritableRoots?: readonly string[];
  /**
   * Folders the user granted for this turn through RequestPermissions
   * (specs/request-permissions-tool.md): writable in both sandboxed modes.
   */
  grantedWritableRoots?: readonly string[];
  /**
   * Services the allowlist proxy adds a stored secret for (specs/credential-broker.md); only with
   * network `allowlist`.
   */
  credentialBrokers?: readonly CredentialBrokerRule[];
  /**
   * Individual Unix-domain sockets (specs/command-sandbox.md, "Unix sockets"), as the user wrote
   * them: allowed ones connect even without network, denied ones never (a deny wins).
   */
  unixSockets?: { allow: readonly string[]; deny: readonly string[] };
  /** Folders the command may not write whatever else allows it (a dry run's original project). */
  protectedRoots?: readonly string[];
  /**
   * A private scratch folder (a dry run's): writable in place of the shared temporary folders and
   * the home tool caches, and the command's TMPDIR and cache folders point into it.
   */
  privateTemporaryRoot?: string;
  /**
   * Run the command in the project's local Linux VM instead of on this Mac
   * (specs/isolated-vm-workspace-v153-row-736.md). Only Bash and TerminalStart set it; the adapter
   * fails the command instead of falling back to a host spawn when the VM cannot run it.
   */
  isolation?: "vm";
}

export interface ExecutionOutputLimit {
  maxInlineBytes?: number;
  maxBufferBytes?: number;
  /**
   * Controls whether stdout/stderr should be persisted to execution output files.
   * General implementation on_truncate in inline Start writing after cutting; Bash from spawn Write directly on the plate
   * This option controls only the file retention after the settlement.
   */
  persistOutput?: "none" | "on_truncate" | "always";
  /** The General Execution Act has a hard limit on each way; Bash The software value of the combined file, each 5 Second check, strictly exceeding after termination. */
  maxPersistedBytes?: number;
  /** General pipe implemented artifact The upper limit; Bash Direct writing keeps the full file and does not use this limit. */
  maxArtifactBytes?: number;
  /**
   * Stop the process tree when a persisted stream reaches maxPersistedBytes.
   * Only controlled collector to execute. Bash The file’s softwares enter into force on the front background and are not affected by this switch.
   */
  killProcessOnPersistedLimit?: boolean;
}

export interface ExecutionRequest {
  command: ExecutionCommand;
  /** Normalized absolute cwd. Bash resolves omitted or relative cwd values from the session cwd. */
  cwd?: string;
  /**
   * Internal Bash prelude used by the Bash tool only. This must never be accepted from
   * user hooks or generic command runners.
   */
  bashPrelude?: ExecutionEmbeddedSearchPrelude;
  /**
   * Internal state capture. Defaults to false and must only be enabled by the Bash tool for
   * foreground executions. This must not be used for hooks or generic shell commands.
   */
  captureCwdAfterSuccess?: boolean;
  env?: ExecutionEnvOverlay;
  stdin?: string | Uint8Array;
  timeoutMs?: number;
  outputLimit?: ExecutionOutputLimit;
  sandbox?: ExecutionSandboxPolicy;
  /**
   * Replaces the workspace's shell environment policy for this command (an isolated subagent's
   * allowlist, specs/subagent-isolation.md). Secret filtering still applies.
   */
  environmentPolicy?: ShellEnvironmentPolicy;
  /**
   * Opt-in memory cap for agent-run shell commands (row 1845, specs/command-sandbox.md, "Shell
   * memory limit"): stop the command when its process tree uses more than `limitMb`, and stop
   * this command when it runs in the background, wrote nothing for 5 minutes and the machine is
   * under memory pressure (`reapIdleBackground`).
   */
  memory?: { limitMb?: number; reapIdleBackground?: boolean };
  trace?: TraceContext;
}

export type ExecutionStatus = "completed" | "failed" | "timed_out" | "cancelled" | "spawn_error";

export type ExecutionFailureType =
  | "spawn_error"
  | "timeout"
  | "cancelled"
  | "sandbox_violation"
  | "output_limit"
  | "memory_limit"
  | "unknown";

export interface ExecutionFailure {
  type: ExecutionFailureType;
  message: string;
  cause?: unknown;
}

export interface ExecutionStreamResult {
  text: string;
  bytes: number;
  truncated: boolean;
  artifactPath?: string;
  artifactBytes?: number;
  artifactTruncated?: boolean;
  /**
   * Set when this stream was written through an output mask (row 3241). The artifact path then
   * contains only sanitized bytes. The generation binds a retained receipt to this exact writer
   * output; neither field contains a secret value.
   */
  sanitized?: true;
  sanitizationGeneration?: string;
}

export interface ExecutionResult {
  status: ExecutionStatus;
  exitCode?: number;
  signal?: string;
  stdout: ExecutionStreamResult;
  stderr: ExecutionStreamResult;
  durationMs: number;
  timedOut: boolean;
  cancelled: boolean;
  startedAt: Date;
  completedAt: Date;
  pid?: number;
  error?: ExecutionFailure;
  /** Internal runtime state captured after a successful command; never provider-visible output. */
  resolvedCwd?: string;
}

/** A single-time counting Bash Progress, not holding full command output. */
export interface ExecutionOutputPreview {
  text: string;
  fullText: string;
  totalLines: number;
  totalBytes: number;
  linesEstimated: boolean;
}

/** Bash Only sent started/progress/completed/failed; by by chunk Export only for use pipe to execute. */
export type ExecutionEvent =
  | {
      type: "started";
      pid?: number;
      timestamp: Date;
    }
  | {
      type: "stdout" | "stderr";
      chunk: Uint8Array;
      text: string;
      timestamp: Date;
    }
  | {
      type: "progress";
      elapsedMs: number;
      pid?: number;
      stdoutBytes: number;
      stderrBytes: number;
      outputPreview?: ExecutionOutputPreview;
      stdoutTail?: string;
      stderrTail?: string;
      timestamp: Date;
    }
  | {
      type: "completed";
      result: ExecutionResult;
      timestamp: Date;
    }
  | {
      type: "failed";
      error: ExecutionFailure;
      timestamp: Date;
    };

/**
 * One call's private output masking capability (row 3241). A fresh stream is created for each
 * execution attempt (a sandbox retry gets its own carry state); the factory closure owns the
 * immutable resolved-value snapshot. It is runtime state only: never put it on an ExecutionRequest,
 * in command arguments, environment, an event, a log or a persisted record.
 */
export interface ExecutionOutputMaskStream {
  write(chunk: Uint8Array): Uint8Array;
  end(): Uint8Array;
}

export interface ExecutionOutputMask {
  createStream(): ExecutionOutputMaskStream;
}

export interface ExecutionRunOptions {
  signal?: AbortSignal;
  onEvent?: (event: ExecutionEvent) => void | Promise<void>;
  context?: ExecutionContext;
  /**
   * Decides the hosts a command in network allowlist mode may reach through the local proxy
   * (specs/command-sandbox.md, "Network allowlist"). Without it, an allowlist command has no
   * network access.
   */
  networkAccess?: ExecutionNetworkAccessPort;
  /**
   * When present, the adapter must sanitize this run's merged Bash output before any byte reaches
   * the output file, progress reader or result (row 3241). Absent keeps the existing direct-file
   * path and exact bytes.
   */
  outputMask?: ExecutionOutputMask;
}

/** One destination a sandboxed command asked the network proxy to reach. */
export interface ExecutionNetworkAccessRequest {
  /** Normalized host name or IP literal (lower case, no brackets, no trailing dot). */
  host: string;
  port: number;
  /** `https` for a CONNECT tunnel, `http` for a plain proxied request (row 1817). */
  protocol?: "http" | "https";
}

export type ExecutionNetworkAccessRefusal =
  | "blocked-by-allowlist"
  | "denied-by-user"
  | "denied-by-rule";

export type ExecutionNetworkAccessDecision =
  | {
      allowed: true;
      /** True only for an exact host the user listed; lets the proxy reach local addresses. */
      allowLocalAddress: boolean;
    }
  | { allowed: false; refusal: ExecutionNetworkAccessRefusal; message: string };

export interface ExecutionNetworkAccessPort {
  decide(
    request: ExecutionNetworkAccessRequest,
    signal?: AbortSignal,
  ): Promise<ExecutionNetworkAccessDecision>;
  /** Called with every refusal the proxy made for this command, including local addresses. */
  onRefused?(request: ExecutionNetworkAccessRequest, reason: string): void;
}

export type BackgroundExecutionStatus = "running" | ExecutionStatus;

export interface BackgroundExecutionStartResult {
  taskId: string;
  status: "running";
  startedAt: Date;
  pid?: number;
  outputPath?: string;
  stderrPersistedOutputPath?: string;
  stdoutPersistedOutputPath?: string;
  /** The paths hold only masked bytes; the generation names the writer's retained receipt. */
  outputSanitized?: true;
  outputSanitizationGeneration?: string;
}

export interface BackgroundExecutionSnapshot {
  taskId: string;
  status: BackgroundExecutionStatus;
  startedAt: Date;
  completedAt?: Date;
  pid?: number;
  stderrBytes?: number;
  stderrTail?: string;
  stdoutBytes?: number;
  stdoutTail?: string;
  outputPath?: string;
  stderrPersistedOutputPath?: string;
  stdoutPersistedOutputPath?: string;
  /** The paths hold only masked bytes; the generation names the writer's retained receipt. */
  outputSanitized?: true;
  outputSanitizationGeneration?: string;
  result?: ExecutionResult;
  error?: ExecutionFailure;
  /**
   * Interactive terminal sessions only (specs/interactive-terminals.md): the exit was already
   * returned to a tool call that was waiting on the terminal, so no completion notification is needed.
   */
  interactiveExitReported?: boolean;
}

export interface ExecutionPort {
  run(request: ExecutionRequest, options?: ExecutionRunOptions): Promise<ExecutionResult>;
  start?(
    request: ExecutionRequest,
    options?: ExecutionRunOptions,
  ): Promise<BackgroundExecutionStartResult>;
  getBackgroundTask?(taskId: string): Promise<BackgroundExecutionSnapshot | undefined>;
  /** Read only the registered background Bash, Fixed reading of the document 8 KiB. */
  readBackgroundBashOutput?(taskId: string, sessionId: string): Promise<BackgroundBashOutputResult>;
  cancelBackgroundTask?(taskId: string): Promise<BackgroundExecutionSnapshot | undefined>;
  /**
   * Effective command sandbox state for a workspace (specs/command-sandbox.md). Re-reads the
   * user-level settings when they changed. Absent on adapters that cannot sandbox.
   */
  resolveCommandSandbox?(scope: CommandSandboxScope): Promise<CommandSandboxState>;
  /**
   * The usable additional folders of the workspace's project (specs/multi-folder-projects.md),
   * read from the user-level file on this machine and re-checked against real paths.
   */
  resolveProjectFolders?(scope: CommandSandboxScope): Promise<ProjectFoldersState>;
  close?(): Promise<void>;
}
