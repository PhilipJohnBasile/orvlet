import type { ProcessTreeRssSampler } from "./memory-guard.js";
import type { SpawnOptions } from "node:child_process";
import type { CommandSandboxEnforcement, CommandSandboxScope } from "@orvlet/shared/command-sandbox";
import type { NetworkEgressEnvPolicy } from "../network/subprocess-env.js";
import type { ResolvedSpawnCommand } from "./execution-command.js";
import type {
  BackgroundExecutionSnapshot,
  BackgroundExecutionStartResult,
  ExecutionResult,
  ExecutionRunOptions,
  ExecutionShellDialect,
} from "@orvlet/contracts";

export interface ExitState {
  code?: number;
  signal?: string;
  error?: Error;
}

export interface BackgroundTaskRecord extends BackgroundExecutionSnapshot {
  sessionId?: string;
  isBash: boolean;
  legacyOutputEncoding: string | null;
  completion: Promise<BackgroundExecutionSnapshot>;
  controller: AbortController;
  externalAbort?: () => void;
  /** The last time the command wrote output (idle background commands are reaped under memory pressure). */
  lastActivityAt?: number;
  /** The task asked to be stopped when idle under memory pressure (row 1845). */
  reapIdleUnderPressure?: boolean;
  /** Why the adapter stopped it (a notice for the transcript). */
  stoppedNotice?: string;
  resolveCompletion: (snapshot: BackgroundExecutionSnapshot) => void;
}

export interface ExecutionOutputPaths {
  outputPath?: string;
  stderrPersistedOutputPath?: string;
  stdoutPersistedOutputPath?: string;
  /** Present only for the versioned sanitized writer (row 3241); the receipt names it. */
  sanitizationGeneration?: string;
}

export interface InternalExecutionRunOptions extends ExecutionRunOptions {
  onOutputEncodingResolved?: (encoding: string | null) => void;
  /** Bash Stop the front view and reboot the file watchdog; Not copying the process or output. */
  bashLifecycle?: {
    isBackgrounded: () => boolean;
    onBackgrounded?: () => void;
    onExit?: () => void;
  };
  onPersistedLimit?: () => void;
  sharePersistedOutputLimitAcrossStreams?: boolean;
  shouldStopOnPersistedLimit?: () => boolean;
  shouldRetainExecutionAfterRootExit?: () => boolean;
}

export type BashBackgroundLifecycleMode = "explicit" | "auto_on_timeout";

export type BashBackgroundLifecycleResult =
  | {
      kind: "foreground";
      result: ExecutionResult;
    }
  | {
      kind: "backgrounded";
      /** Moved by a Send now in Join mode rather than by its deadline. */
      requested?: true;
      task: BackgroundExecutionStartResult;
    };

export interface PreparedChildSpawn {
  command: ResolvedSpawnCommand;
  cwdDialect: ExecutionShellDialect;
  cwdFilePath?: string;
  spawnOptions: SpawnOptions;
  /** Releases resources held for the command (the network proxy lease) after it exited. */
  release?: () => void;
}

export interface ActiveExecutionRecord {
  completion: Promise<void>;
  resolveCompletion: () => void;
  stop: (reason: StopReason) => void;
}

export interface NodeExecutionAdapterOptions {
  /** Command sandbox settings location and test seams (specs/command-sandbox.md). */
  commandSandbox?: {
    settingsPath?: string;
    enforcement?: CommandSandboxEnforcement;
    homeDir?: string;
    tmpDir?: string;
  };
  /** Project folders file location (specs/multi-folder-projects.md); a test seam. */
  projectFolders?: {
    settingsPath?: string;
    homeDir?: string;
  };
  /**
   * The workspace this adapter runs commands for (specs/shell-environment-policy.md): its shell
   * environment policy filters every spawned process. Absent means the default policy.
   */
  workspaceScope?: CommandSandboxScope;
  /** Test seams of the shell memory limit (row 1845); the defaults are in memory-guard.ts. */
  memory?: {
    sample?: ProcessTreeRssSampler;
    sampleIntervalMs?: number;
    pressure?: () => Promise<boolean>;
    idleBackgroundMs?: number;
    pressureCheckMs?: number;
  };
  outputRootDir?: string;
  maxPersistedOutputBytes?: number;
  network?: NetworkEgressEnvPolicy;
  platform?: NodeJS.Platform;
  processEnv?: NodeJS.ProcessEnv;
  progressIntervalMs?: number;
  progressTailBytes?: number;
  progressThresholdMs?: number;
}

export type OutputPersistenceMode = "none" | "on_truncate" | "always";

export type StopReason = "timeout" | "cancelled" | "output_limit" | "memory_limit";
