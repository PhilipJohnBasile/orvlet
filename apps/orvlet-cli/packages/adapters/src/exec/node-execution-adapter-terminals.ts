// Interactive terminal sessions of the execution adapter (specs/interactive-terminals.md).
//
// A session is an entry of the adapter's background task table, so Stop in the Background tasks
// pane, TaskStop, the output tail endpoint and close() work for it exactly as for a background
// command.

import { spawn, type ChildProcess } from "node:child_process";
import { access, stat } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { join } from "node:path";
import {
  attachParentDeathWatchdog,
  processGroupWatchdogCommand,
  withParentDeathWatchdogStdio,
} from "@orvlet/shared/parent-death-watchdog";
import {
  createTerminalId,
  type BackgroundExecutionSnapshot,
  type ExecutionResult,
  type ExecutionSandboxEnforcement,
  type InteractiveTerminalOutput,
  type InteractiveTerminalPort,
  type InteractiveTerminalSummary,
  type InteractiveTerminalStartRequest,
  type InteractiveTerminalWait,
} from "@orvlet/contracts";
import { buildExecutionEnv, type ResolvedSpawnCommand } from "./execution-command.js";
import { wrapSpawnCommandWithSandbox } from "./command-sandbox-spawn.js";
import { isolatedVmEnforcement, prepareIsolatedVmSpawn } from "./isolated-vm-spawn.js";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { resolveDefaultOutputRootDir, sanitizePathSegment } from "./execution-utils.js";
import type { BackgroundTaskRecord } from "./execution-adapter-types.js";
import {
  InteractiveTerminalSession,
  type TerminalExit,
  type TerminalSessionLimits,
} from "./interactive-terminal-session.js";
import { NodeExecutionAdapterLifecycle } from "./node-execution-adapter-lifecycle.js";
import { loadNodePty, type PtyModule } from "./node-pty-loader.js";
import { BASH_SIGTERM_TO_SIGKILL_MS, signalPosixProcessTree } from "./process-tree.js";

export const MAX_TERMINALS_PER_SESSION = 8;
export const TERMINAL_IDLE_TIMEOUT_MS = 30 * 60 * 1000;
const EXIT_AFTER_KILL_MS = 3_000;
const MAX_RETAINED_EXITED_TERMINALS = 32;

interface TerminalEntry {
  session: InteractiveTerminalSession;
  record: BackgroundTaskRecord;
  watcher?: ChildProcess;
  idleTimer?: NodeJS.Timeout;
  killTimer?: NodeJS.Timeout;
  exitReported?: boolean;
  /** Removes the VM request of a VM-isolated terminal once it exited. */
  release?: () => void;
}

export interface TerminalTestSeams {
  /** Replaces node-pty loading (tests). */
  loadPty?: () => Promise<PtyModule>;
  idleTimeoutMs?: number;
  limits?: Partial<TerminalSessionLimits>;
  maxTerminalsPerSession?: number;
}

export class NodeExecutionAdapterTerminals
  extends NodeExecutionAdapterLifecycle
  implements InteractiveTerminalPort
{
  private readonly terminals = new Map<string, TerminalEntry>();
  /** Test seams; production leaves them unset. */
  terminalTestSeams: TerminalTestSeams = {};

  async startTerminal(
    request: InteractiveTerminalStartRequest,
    wait: InteractiveTerminalWait,
  ): Promise<InteractiveTerminalOutput> {
    if (this.closePromise) throw new Error("Execution adapter is shutting down");
    const sessionId = String(request.trace?.sessionId ?? "");
    if (!sessionId) throw new Error("A terminal needs the session that owns it.");
    const limit = this.terminalTestSeams.maxTerminalsPerSession ?? MAX_TERMINALS_PER_SESSION;
    const running = [...this.terminals.values()].filter(
      (entry) => entry.session.sessionId === sessionId && entry.session.running,
    );
    if (running.length >= limit) {
      throw new Error(
        `At most ${limit} terminals can run at once. Close one first: ${running
          .map((entry) => entry.session.terminalId)
          .join(", ")}.`,
      );
    }
    await assertDirectory(request.cwd);

    let pty: PtyModule;
    try {
      pty = await (this.terminalTestSeams.loadPty?.() ?? loadNodePty(this.processEnv));
    } catch (error) {
      throw new Error(
        `Interactive terminals are not available in this build: ${error instanceof Error ? error.message : String(error)}`,
      );
    }

    const env = buildExecutionEnv(request.env, {
      network: this.options.network,
      platform: this.platform,
      processEnv: this.processEnv,
      environmentPolicy: request.environmentPolicy ?? (await this.resolveEnvironmentPolicy()),
    });
    const shell = request.shell ?? (await firstExecutable(["/bin/bash", "/bin/sh"])) ?? "/bin/sh";
    const baseCommand: ResolvedSpawnCommand = {
      file: shell,
      args: ["-c", request.command],
      cwdDialect: "posix",
      shell: false,
    };
    const terminalEnv = { TERM: "dumb", NO_COLOR: "1", PAGER: "cat", GIT_PAGER: "cat" };
    // VM isolation (specs/isolated-vm-workspace-v153-row-736.md): the same adapter route as Bash; the
    // runner relays the PTY into a guest terminal and never falls back to a host shell.
    const vmEnforcement = isolatedVmEnforcement(request.sandbox);
    const sandboxed: { command: ResolvedSpawnCommand; env?: Record<string, string>; release?: () => void } =
      vmEnforcement
        ? await this.prepareIsolatedVmTerminal(request, vmEnforcement, { ...env, ...terminalEnv })
        : await wrapSpawnCommandWithSandbox(baseCommand, request.sandbox, this.commandSandboxStore, {
            homeDir: this.options.commandSandbox?.homeDir,
            tmpDir: this.options.commandSandbox?.tmpDir,
            platform: this.platform,
            herdFolderReady: this.herdSocketFolderReady,
          });
    const spawnEnv: Record<string, string> = {};
    // A VM runner gets only its own minimal environment; the guest command's comes from the request.
    for (const [key, value] of Object.entries(vmEnforcement ? { ...sandboxed.env } : { ...env, ...sandboxed.env })) {
      if (typeof value === "string") spawnEnv[key] = value;
    }
    Object.assign(spawnEnv, {
      ...terminalEnv,
      COLUMNS: String(request.cols),
      LINES: String(request.rows),
    });

    const terminalId = createTerminalId(request.command, crypto.randomUUID().replaceAll("-", ""));
    const rootDir = this.options.outputRootDir ?? resolveDefaultOutputRootDir(this.options.processEnv);
    const outputPath = join(rootDir, sanitizePathSegment(sessionId), `${terminalId}.log`);
    const startedAt = new Date();
    let ptyProcess: ReturnType<PtyModule["spawn"]>;
    try {
      ptyProcess = pty.spawn(sandboxed.command.file, sandboxed.command.args, {
        name: "dumb",
        cols: request.cols,
        rows: request.rows,
        cwd: request.cwd,
        env: spawnEnv,
      });
    } catch (error) {
      sandboxed.release?.();
      throw error;
    }

    const controller = new AbortController();
    let resolveCompletion: (snapshot: BackgroundExecutionSnapshot) => void = () => undefined;
    const completion = new Promise<BackgroundExecutionSnapshot>((resolve) => {
      resolveCompletion = resolve;
    });
    const record: BackgroundTaskRecord = {
      taskId: terminalId,
      status: "running",
      startedAt,
      pid: ptyProcess.pid,
      outputPath,
      stdoutPersistedOutputPath: outputPath,
      sessionId,
      isBash: true,
      legacyOutputEncoding: null,
      completion,
      controller,
      resolveCompletion,
    };
    const entry: TerminalEntry = {
      record,
      session: undefined as unknown as InteractiveTerminalSession,
      ...(vmEnforcement && sandboxed.release ? { release: sandboxed.release } : {}),
    };
    entry.session = new InteractiveTerminalSession({
      terminalId,
      sessionId,
      command: request.command,
      pty: ptyProcess,
      startedAt,
      outputPath,
      ...(this.terminalTestSeams.limits ? { limits: this.terminalTestSeams.limits } : {}),
      onActivity: () => this.touchTerminal(entry),
      onExit: (exit, reported) => this.finishTerminal(entry, exit, reported),
    });
    this.terminals.set(terminalId, entry);
    this.backgroundTasks.set(terminalId, record);
    controller.signal.addEventListener("abort", () => this.stopTerminal(entry), { once: true });
    entry.watcher = this.startTerminalWatcher(ptyProcess.pid);
    this.touchTerminal(entry);
    this.pruneExitedTerminals();

    return await entry.session.waitAndTake(wait);
  }

  async writeTerminal(
    terminalId: string,
    sessionId: string,
    data: string,
    wait: InteractiveTerminalWait,
  ): Promise<InteractiveTerminalOutput> {
    const entry = this.requireTerminal(terminalId, sessionId);
    entry.session.write(data);
    return await entry.session.waitAndTake(wait);
  }

  async readTerminal(
    terminalId: string,
    sessionId: string,
    wait: InteractiveTerminalWait,
  ): Promise<InteractiveTerminalOutput> {
    const entry = this.requireTerminal(terminalId, sessionId);
    return await entry.session.waitAndTake(wait);
  }

  async closeTerminal(terminalId: string, sessionId: string): Promise<InteractiveTerminalOutput> {
    const entry = this.requireTerminal(terminalId, sessionId);
    if (entry.session.running) {
      const exited = entry.session.waitForExit(BASH_SIGTERM_TO_SIGKILL_MS + EXIT_AFTER_KILL_MS);
      this.stopTerminal(entry);
      await exited;
    }
    return entry.session.takeNow();
  }

  /** The session's terminals, newest last; output is never included (row 2841). */
  listTerminals(sessionId: string): InteractiveTerminalSummary[] {
    return [...this.terminals.values()]
      .filter((entry) => entry.session.sessionId === sessionId)
      .map((entry) => {
        const exit = entry.session.exit;
        return {
          terminalId: entry.session.terminalId,
          status: exit ? exit.status : ("running" as const),
          command: entry.session.command,
          startedAt: entry.session.startedAt,
          pid: entry.session.pid,
          ...(exit?.exitCode === undefined ? {} : { exitCode: exit.exitCode }),
          ...(exit?.signal === undefined ? {} : { signal: exit.signal }),
        };
      })
      .sort((a, b) => a.startedAt.getTime() - b.startedAt.getTime());
  }

  async stopInteractiveTerminals(sessionId: string): Promise<number> {
    let stopped = 0;
    for (const entry of this.terminals.values()) {
      if (entry.session.sessionId !== sessionId || !entry.session.running) continue;
      entry.record.status = "cancelled";
      this.stopTerminal(entry);
      stopped += 1;
    }
    return stopped;
  }

  protected override snapshot(record: BackgroundTaskRecord): BackgroundExecutionSnapshot {
    const base = super.snapshot(record);
    const entry = this.terminals.get(record.taskId);
    if (!entry) return base;
    return {
      ...base,
      stdoutBytes: entry.session.outputBytes,
      stdoutTail: entry.session.outputTail,
      ...(entry.exitReported === undefined ? {} : { interactiveExitReported: entry.exitReported }),
    };
  }

  protected override async shutdown(): Promise<void> {
    const running = [...this.terminals.values()].filter((entry) => entry.session.running);
    const exits = running.map((entry) =>
      entry.session.waitForExit(BASH_SIGTERM_TO_SIGKILL_MS + EXIT_AFTER_KILL_MS),
    );
    for (const entry of running) {
      entry.record.status = "cancelled";
      this.stopTerminal(entry);
    }
    await Promise.allSettled(exits);
    await super.shutdown();
  }

  private requireTerminal(terminalId: string, sessionId: string): TerminalEntry {
    const entry = this.terminals.get(terminalId);
    if (!entry || entry.session.sessionId !== sessionId) {
      throw new Error(`Terminal ${terminalId} was not found. Start one with TerminalStart.`);
    }
    return entry;
  }

  private touchTerminal(entry: TerminalEntry): void {
    if (!entry.session?.running) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.idleTimer = setTimeout(
      () => this.stopTerminal(entry),
      this.terminalTestSeams.idleTimeoutMs ?? TERMINAL_IDLE_TIMEOUT_MS,
    );
    entry.idleTimer.unref?.();
  }

  /** SIGTERM to the process group and descendants, SIGKILL after the grace period. */
  private stopTerminal(entry: TerminalEntry): void {
    const session = entry.session;
    if (!session.running || entry.killTimer) return;
    session.markStopRequested();
    const pid = session.pid;
    void signalPosixProcessTree(pid, "SIGTERM");
    entry.killTimer = setTimeout(() => {
      if (!session.running) return;
      void signalPosixProcessTree(pid, "SIGKILL");
      // node-pty reports the exit when the pty closes; if a descendant keeps it open, still finish.
      const force = setTimeout(() => {
        if (session.running) {
          this.finishTerminal(entry, { status: "stopped", signal: "SIGKILL", completedAt: new Date() }, false);
        }
      }, EXIT_AFTER_KILL_MS);
      force.unref?.();
    }, BASH_SIGTERM_TO_SIGKILL_MS);
    entry.killTimer.unref?.();
  }

  private async prepareIsolatedVmTerminal(
    request: InteractiveTerminalStartRequest,
    enforcement: ExecutionSandboxEnforcement,
    environment: Record<string, string | undefined>,
  ): Promise<{ command: ResolvedSpawnCommand; env: Record<string, string>; release: () => void }> {
    const { settings, error } = await this.commandSandboxStore.readSettings();
    if (error) throw new Error(`The isolated VM could not run this terminal: ${error} The command was not run on this Mac.`);
    const vm = await prepareIsolatedVmSpawn({
      command: { shell: request.command },
      hostCwd: request.cwd,
      enforcement,
      resources: settings.isolatedVm,
      environment,
      terminal: { columns: request.cols, rows: request.rows },
      offline: currentOfflineModeState()?.isOffline() === true,
      ...(this.options.commandSandbox?.homeDir ? { homeDir: this.options.commandSandbox.homeDir } : {}),
      ...(this.options.commandSandbox?.tmpDir ? { tmpDir: this.options.commandSandbox.tmpDir } : {}),
      ...(this.isolatedVmTestSeams.hasVirtualizationEntitlement
        ? { hasVirtualizationEntitlement: this.isolatedVmTestSeams.hasVirtualizationEntitlement }
        : {}),
    });
    return { command: vm.command, env: vm.env, release: vm.release };
  }

  private finishTerminal(entry: TerminalEntry, exit: TerminalExit, reported: boolean): void {
    const record = entry.record;
    if (record.result) return;
    if (entry.idleTimer) clearTimeout(entry.idleTimer);
    entry.release?.();
    entry.exitReported = reported;
    // Closing the watcher's pipe lets it end whatever is left of the process group.
    const pipe = entry.watcher?.stdio?.[3] as { destroy?: () => void } | null | undefined;
    try {
      pipe?.destroy?.();
    } catch {
      // Already closed.
    }
    const status: ExecutionResult["status"] =
      exit.status === "stopped" ? "cancelled" : exit.exitCode === 0 ? "completed" : "failed";
    const tail = entry.session.outputTail;
    const result: ExecutionResult = {
      status,
      ...(exit.exitCode === undefined ? {} : { exitCode: exit.exitCode }),
      ...(exit.signal ? { signal: exit.signal } : {}),
      stdout: {
        text: tail,
        bytes: entry.session.outputBytes,
        truncated: entry.session.outputBytes > Buffer.byteLength(tail, "utf8"),
        ...(record.outputPath ? { artifactPath: record.outputPath } : {}),
      },
      stderr: { text: "", bytes: 0, truncated: false },
      durationMs: exit.completedAt.getTime() - record.startedAt.getTime(),
      timedOut: false,
      cancelled: status === "cancelled",
      startedAt: record.startedAt,
      completedAt: exit.completedAt,
      pid: record.pid,
    };
    record.status = status;
    record.completedAt = exit.completedAt;
    record.result = result;
    void entry.session.flushLog().then(() => record.resolveCompletion(this.snapshot(record)));
  }

  private startTerminalWatcher(pid: number): ChildProcess | undefined {
    const command = processGroupWatchdogCommand(pid, { platform: this.platform });
    if (!command) return undefined;
    try {
      const watcher = spawn(command.file, command.args, {
        detached: true,
        stdio: withParentDeathWatchdogStdio(["ignore", "ignore", "ignore"]) as never,
      });
      watcher.once("error", () => undefined);
      attachParentDeathWatchdog(watcher);
      watcher.unref();
      return watcher;
    } catch {
      return undefined;
    }
  }

  private pruneExitedTerminals(): void {
    const exited = [...this.terminals.values()].filter((entry) => !entry.session.running);
    for (const entry of exited.slice(0, Math.max(0, exited.length - MAX_RETAINED_EXITED_TERMINALS))) {
      this.terminals.delete(entry.session.terminalId);
    }
  }
}

async function assertDirectory(path: string): Promise<void> {
  try {
    if ((await stat(path)).isDirectory()) return;
  } catch {
    // Reported below.
  }
  throw new Error(`The working folder does not exist: ${path}`);
}

async function firstExecutable(paths: readonly string[]): Promise<string | undefined> {
  for (const path of paths) {
    try {
      await access(path, fsConstants.X_OK);
      return path;
    } catch {
      // Try the next one.
    }
  }
  return undefined;
}
