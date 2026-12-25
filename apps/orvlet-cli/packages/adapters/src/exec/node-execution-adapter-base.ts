import { randomBytes } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { BASH_SANITIZED_OUTPUT_DIR } from "@orvlet/shared/bash-sanitized-output";
import { herdSocketFolder } from "@orvlet/shared/herd-socket";
import { resolveBashMaxOutputLength } from "./bash-output-policy.js";
import type { ShellEnvironmentPolicy } from "@orvlet/shared/shell-environment";
import { CommandSandboxSettingsStore } from "../sandbox/settings-store.js";
import { ProjectFoldersStore } from "../sandbox/project-folders-store.js";
import { CommandNetworkProxy } from "../sandbox/network-proxy.js";
import { ShellInitSnapshotManager, cleanupStaleShellInitSnapshots } from "./shell-init-snapshot.js";
import { OutputCollector, type AggregatePersistedOutputBudget } from "./output-collector.js";
import {
  DEFAULT_INLINE_OUTPUT_BYTES,
  BASH_RUNTIME_OUTPUT_LIMIT_BYTES,
  DEFAULT_MAX_PERSISTED_OUTPUT_BYTES,
  DEFAULT_PROGRESS_INTERVAL_MS,
  DEFAULT_PROGRESS_TAIL_BYTES,
  DEFAULT_PROGRESS_THRESHOLD_MS,
  isBashMergedOutputRequest,
  resolveDefaultOutputRootDir,
  sanitizePathSegment,
} from "./execution-utils.js";
import {
  IDLE_BACKGROUND_MS,
  IDLE_REAP_NOTICE,
  MEMORY_PRESSURE_CHECK_MS,
  isMemoryPressureHigh,
} from "./memory-guard.js";
import type {
  ActiveExecutionRecord,
  BackgroundTaskRecord,
  ExecutionOutputPaths,
  NodeExecutionAdapterOptions,
  StopReason,
} from "./execution-adapter-types.js";
import type {
  BackgroundExecutionSnapshot,
  ExecutionEvent,
  ExecutionRequest,
  ExecutionResult,
} from "@orvlet/contracts";

export class NodeExecutionAdapterBase {
  protected readonly activeExecutions = new Map<string, ActiveExecutionRecord>();

  protected readonly backgroundTasks = new Map<string, BackgroundTaskRecord>();

  protected readonly pendingBashProcessTreeKills = new Map<Promise<void>, { ref(): unknown }>();

  protected readonly shellInitRetentionCleanup: Promise<unknown>;

  /**
   * Startup creation of the configured Herd folder (specs/herd-sandbox-lifecycle.md): the desktop
   * Host creates it in createHerdService, and this adapter is the host for headless CLI runs, so
   * it does the same here. Bubblewrap preparation awaits it and still fails closed if the folder
   * is absent or unsafe; creation never happens while planning mounts.
   */
  protected readonly herdSocketFolderReady: Promise<void>;

  protected readonly shellInitSnapshots = new ShellInitSnapshotManager();

  protected readonly outputPathsByRequest = new WeakMap<ExecutionRequest, ExecutionOutputPaths>();

  /** Separate cache so one request object can never switch between raw and masked paths. */
  protected readonly sanitizedOutputPathsByRequest = new WeakMap<ExecutionRequest, ExecutionOutputPaths>();

  protected closePromise?: Promise<void>;

  protected readonly options: NodeExecutionAdapterOptions;

  private commandSandboxStoreInstance?: CommandSandboxSettingsStore;

  /** VM isolation test seams (specs/isolated-vm-workspace-v153-row-736.md); production leaves them unset. */
  isolatedVmTestSeams: { hasVirtualizationEntitlement?: (runnerPath: string) => Promise<boolean> } = {};

  private projectFoldersStoreInstance?: ProjectFoldersStore;

  private networkProxyInstance?: CommandNetworkProxy;

  constructor(options: NodeExecutionAdapterOptions = {}) {
    this.options = options;
    const rootDir = options.outputRootDir ?? resolveDefaultOutputRootDir(options.processEnv);
    this.shellInitRetentionCleanup = cleanupStaleShellInitSnapshots({ rootDir }).catch(
      () => undefined,
    );
    const herdFolder =
      process.platform === "linux"
        ? herdSocketFolder(process.env, options.commandSandbox?.homeDir ?? homedir())
        : undefined;
    this.herdSocketFolderReady =
      herdFolder === undefined
        ? Promise.resolve()
        : mkdir(herdFolder, { recursive: true, mode: 0o700 })
            .then(() => chmod(herdFolder, 0o700))
            .catch(() => undefined);
  }

  protected createOutputCollector(
    request: ExecutionRequest,
    streamName: "stdout" | "stderr",
    legacyOutputEncoding: string | null,
    onPersistedLimit?: () => void,
    aggregatePersistedBudget?: AggregatePersistedOutputBudget,
  ): OutputCollector {
    const persistOutput = request.outputLimit?.persistOutput ?? "none";
    const outputPath = this.outputPathForRequest(request, streamName);
    return new OutputCollector({
      maxInlineBytes: this.inlineLimit(request),
      maxPersistedBytes: this.persistedOutputLimit(request),
      legacyOutputEncoding,
      maxTailBytes: this.progressTailBytes,
      onPersistedLimit,
      outputPath,
      persistOutput,
      aggregatePersistedBudget,
    });
  }

  protected outputPathForRequest(
    request: ExecutionRequest,
    streamName: "stdout" | "stderr",
    sanitized = false,
  ): string | undefined {
    const paths = this.outputPathsForRequest(request, sanitized);
    return streamName === "stdout"
      ? paths.stdoutPersistedOutputPath
      : paths.stderrPersistedOutputPath;
  }

  protected outputPathsForRequest(
    request: ExecutionRequest,
    sanitized = false,
  ): ExecutionOutputPaths {
    const persistOutput = request.outputLimit?.persistOutput ?? "none";
    const usesBashMergedOutput = isBashMergedOutputRequest(request);
    if (persistOutput === "none" && !usesBashMergedOutput) return {};
    if (!usesBashMergedOutput && sanitized) {
      // Only the merged Bash file has the row 3241 writer; other calls keep the raw path.
      sanitized = false;
    }

    const cache = sanitized ? this.sanitizedOutputPathsByRequest : this.outputPathsByRequest;
    const existing = cache.get(request);
    if (existing) return existing;

    const baseRootDir =
      this.options.outputRootDir ?? resolveDefaultOutputRootDir(this.options.processEnv);
    // A versioned subdirectory keeps historical output names untrusted by default (row 3241).
    const rootDir = sanitized ? join(baseRootDir, BASH_SANITIZED_OUTPUT_DIR) : baseRootDir;
    const sessionId = sanitizePathSegment(String(request.trace?.sessionId ?? "unknown-session"));
    const toolCallId = sanitizePathSegment(
      String(request.trace?.attributes?.toolCallId ?? crypto.randomUUID()),
    );
    const stdoutPersistedOutputPath = join(rootDir, sessionId, `${toolCallId}-stdout.log`);
    if (usesBashMergedOutput) {
      const paths = {
        outputPath: stdoutPersistedOutputPath,
        stdoutPersistedOutputPath,
        ...(sanitized ? { sanitizationGeneration: randomBytes(16).toString("hex") } : {}),
      };
      cache.set(request, paths);
      return paths;
    }
    const stderrPersistedOutputPath = join(rootDir, sessionId, `${toolCallId}-stderr.log`);
    const paths = {
      outputPath: stdoutPersistedOutputPath,
      stderrPersistedOutputPath,
      stdoutPersistedOutputPath,
    };
    cache.set(request, paths);
    return paths;
  }

  protected inlineLimit(request: ExecutionRequest): number {
    return (
      request.outputLimit?.maxInlineBytes ??
      request.outputLimit?.maxBufferBytes ??
      DEFAULT_INLINE_OUTPUT_BYTES
    );
  }

  protected bashInlineLimit(request: ExecutionRequest): number {
    return resolveBashMaxOutputLength(this.processEnv, this.inlineLimit(request));
  }

  protected persistedOutputLimit(request: ExecutionRequest): number {
    return (
      request.outputLimit?.maxPersistedBytes ??
      this.options.maxPersistedOutputBytes ??
      (isBashMergedOutputRequest(request)
        ? BASH_RUNTIME_OUTPUT_LIMIT_BYTES
        : DEFAULT_MAX_PERSISTED_OUTPUT_BYTES)
    );
  }

  protected createBackgroundTaskRecord(args: {
    controller: AbortController;
    outputPaths: ExecutionOutputPaths;
    startedAt: Date;
    taskId: string;
    request: ExecutionRequest;
  }): BackgroundTaskRecord {
    let resolveCompletion: (snapshot: BackgroundExecutionSnapshot) => void = () => undefined;
    const completion = new Promise<BackgroundExecutionSnapshot>((resolve) => {
      resolveCompletion = resolve;
    });
    if (args.request.memory?.reapIdleBackground === true) this.ensureIdleBackgroundReaper();
    const { sanitizationGeneration, ...outputPaths } = args.outputPaths;
    return {
      completion,
      controller: args.controller,
      resolveCompletion,
      startedAt: args.startedAt,
      status: "running",
      taskId: args.taskId,
      sessionId: args.request.trace?.sessionId,
      lastActivityAt: args.startedAt.getTime(),
      reapIdleUnderPressure: args.request.memory?.reapIdleBackground === true,
      isBash: isBashMergedOutputRequest(args.request),
      legacyOutputEncoding: null,
      ...outputPaths,
      ...(sanitizationGeneration
        ? {
            outputSanitized: true as const,
            outputSanitizationGeneration: sanitizationGeneration,
          }
        : {}),
    };
  }

  protected updateBackgroundTaskRecordFromEvent(
    record: BackgroundTaskRecord,
    event: ExecutionEvent,
  ): void {
    if (event.type === "started") {
      record.pid = event.pid;
      return;
    }
    if (event.type !== "progress") return;
    record.pid = event.pid ?? record.pid;
    if (event.stdoutBytes !== record.stdoutBytes || event.stderrBytes !== record.stderrBytes) {
      record.lastActivityAt = event.timestamp.getTime();
    }
    record.stderrBytes = event.stderrBytes;
    record.stderrTail = event.stderrTail;
    record.stdoutBytes = event.stdoutBytes;
    record.stdoutTail = event.stdoutTail;
  }

  private idleReaperTimer?: NodeJS.Timeout;

  /**
   * Row 1845: while a background command that asked for it is running, check memory pressure
   * regularly and stop the ones that wrote nothing for 5 minutes, each with a notice that reaches
   * the transcript through the task's result.
   */
  private ensureIdleBackgroundReaper(): void {
    if (this.idleReaperTimer) return;
    const timer = setInterval(() => {
      void this.reapIdleBackgroundTasks().catch(() => undefined);
    }, this.options.memory?.pressureCheckMs ?? MEMORY_PRESSURE_CHECK_MS);
    timer.unref?.();
    this.idleReaperTimer = timer;
  }

  /** Stops the idle background commands that asked for it when memory is under pressure; the stopped task ids. */
  async reapIdleBackgroundTasks(now = Date.now()): Promise<string[]> {
    const idleMs = this.options.memory?.idleBackgroundMs ?? IDLE_BACKGROUND_MS;
    const candidates = [...this.backgroundTasks.values()].filter((record) => record.status === "running" && record.reapIdleUnderPressure);
    if (candidates.length === 0) {
      if (this.idleReaperTimer) clearInterval(this.idleReaperTimer);
      this.idleReaperTimer = undefined;
      return [];
    }
    const idle = candidates.filter((record) => now - (record.lastActivityAt ?? record.startedAt.getTime()) >= idleMs);
    if (idle.length === 0) return [];
    if (!(await (this.options.memory?.pressure ?? isMemoryPressureHigh)())) return [];
    for (const record of idle) {
      record.stoppedNotice = IDLE_REAP_NOTICE;
      record.status = "cancelled";
      record.controller.abort();
    }
    return idle.map((record) => record.taskId);
  }

  protected finalizeBackgroundTaskRecord(
    record: BackgroundTaskRecord,
    result: ExecutionResult,
  ): void {
    if (record.stoppedNotice) {
      result = { ...result, error: { type: "memory_limit", message: record.stoppedNotice } };
    }
    record.status = result.status;
    record.completedAt = result.completedAt;
    record.pid = result.pid ?? record.pid;
    record.result = result;
    record.error = result.error;
    record.resolveCompletion(this.snapshot(record));
  }

  protected snapshot(record: BackgroundTaskRecord): BackgroundExecutionSnapshot {
    return {
      taskId: record.taskId,
      status: record.status,
      startedAt: record.startedAt,
      completedAt: record.completedAt,
      pid: record.pid,
      stderrBytes: record.stderrBytes,
      stderrTail: record.stderrTail,
      stdoutBytes: record.stdoutBytes,
      stdoutTail: record.stdoutTail,
      outputPath: record.outputPath,
      stderrPersistedOutputPath: record.stderrPersistedOutputPath,
      stdoutPersistedOutputPath: record.stdoutPersistedOutputPath,
      ...(record.outputSanitized ? { outputSanitized: true as const } : {}),
      ...(record.outputSanitizationGeneration
        ? { outputSanitizationGeneration: record.outputSanitizationGeneration }
        : {}),
      result: record.result,
      error: record.error,
    };
  }

  protected get commandSandboxStore(): CommandSandboxSettingsStore {
    this.commandSandboxStoreInstance ??= new CommandSandboxSettingsStore({
      env: this.processEnv,
      platform: this.platform,
      ...(this.options.commandSandbox?.settingsPath
        ? { settingsPath: this.options.commandSandbox.settingsPath }
        : {}),
      ...(this.options.commandSandbox?.enforcement
        ? { enforcement: this.options.commandSandbox.enforcement }
        : {}),
    });
    return this.commandSandboxStoreInstance;
  }

  protected get projectFoldersStore(): ProjectFoldersStore {
    this.projectFoldersStoreInstance ??= new ProjectFoldersStore({
      ...(this.options.projectFolders?.settingsPath
        ? { settingsPath: this.options.projectFolders.settingsPath }
        : {}),
      ...(this.options.projectFolders?.homeDir ? { homeDir: this.options.projectFolders.homeDir } : {}),
    });
    return this.projectFoldersStoreInstance;
  }

  /**
   * Shell environment policy of this adapter's workspace (specs/shell-environment-policy.md),
   * re-read with the sandbox settings file. Every spawn goes through it, so each consumer of the
   * port (Bash, terminals, hooks, formatters) inherits the same filtered environment.
   */
  protected async resolveEnvironmentPolicy(): Promise<ShellEnvironmentPolicy> {
    return this.commandSandboxStore.resolveEnvironmentPolicy(this.options.workspaceScope ?? {});
  }

  /** Loopback proxy for network allowlist commands; listens only while such a command runs. */
  protected get networkProxy(): CommandNetworkProxy {
    this.networkProxyInstance ??= new CommandNetworkProxy();
    return this.networkProxyInstance;
  }

  protected get platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform;
  }

  protected get processEnv(): NodeJS.ProcessEnv {
    return this.options.processEnv ?? process.env;
  }

  protected get progressIntervalMs(): number {
    return Math.max(1, this.options.progressIntervalMs ?? DEFAULT_PROGRESS_INTERVAL_MS);
  }

  protected get progressTailBytes(): number {
    return Math.max(0, this.options.progressTailBytes ?? DEFAULT_PROGRESS_TAIL_BYTES);
  }

  protected get progressThresholdMs(): number {
    return Math.max(0, this.options.progressThresholdMs ?? DEFAULT_PROGRESS_THRESHOLD_MS);
  }

  protected completeActiveExecution(executionId: string): void {
    const record = this.activeExecutions.get(executionId);
    if (!record) return;
    record.resolveCompletion();
    this.activeExecutions.delete(executionId);
  }

  protected registerActiveExecution(stop: (reason: StopReason) => void): string {
    const executionId = crypto.randomUUID();
    let resolveCompletion: () => void = () => undefined;
    const completion = new Promise<void>((resolve) => {
      resolveCompletion = resolve;
    });
    this.activeExecutions.set(executionId, {
      completion,
      resolveCompletion,
      stop,
    });
    return executionId;
  }

  async close(): Promise<void> {
    this.closePromise ??= this.shutdown();
    return await this.closePromise;
  }

  protected async shutdown(): Promise<void> {
    if (this.idleReaperTimer) clearInterval(this.idleReaperTimer);
    this.idleReaperTimer = undefined;
    for (const record of this.backgroundTasks.values()) {
      if (record.status === "running") {
        record.status = "cancelled";
        record.controller.abort();
      }
    }

    const activeExecutions = Array.from(this.activeExecutions.values());
    for (const record of activeExecutions) {
      record.stop("cancelled");
    }

    await Promise.allSettled(activeExecutions.map((record) => record.completion));
    // Not after writing pipe Preserved, only await Promise will give Node in SIGKILL The first to leave.
    // active execution All initiatives have been completed, all initiatives have already been registered; only in shutdown Quote existing handle clean.
    for (const handle of this.pendingBashProcessTreeKills.values()) handle.ref();
    await Promise.allSettled(Array.from(this.pendingBashProcessTreeKills.keys()));
    await this.shellInitRetentionCleanup;
    await this.shellInitSnapshots.cleanup();
    await this.networkProxyInstance?.close();
  }
}
