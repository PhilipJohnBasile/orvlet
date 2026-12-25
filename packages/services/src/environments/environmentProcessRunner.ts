// Local Host-owned process runs for project environments and dev servers
// (specs/project-environments.md, "Processes"). One owner: this runner holds every run's state.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { Emitter, type Event } from "@orvlet/rpc";
import type {
  EnvironmentActionTaskState,
  EnvironmentRunKind,
  EnvironmentRunOutput,
  EnvironmentRunOutputChunk,
  EnvironmentRunSnapshot,
} from "@orvlet/shared";
import {
  shouldSpawnInDetachedProcessGroup,
  terminateProcessTree,
} from "#src/process/processTreeTerminator.js";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";

const MAX_OUTPUT_CHARS_PER_RUN = 1024 * 1024;
const MAX_FINISHED_RUNS = 50;
const FORCE_KILL_AFTER_MS = 3_000;

export interface StartEnvironmentRunInput {
  kind: EnvironmentRunKind;
  targetId: string;
  name: string;
  command: string;
  cwd: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  actionOwner?: EnvironmentActionTaskState;
  stopOnSettle?: boolean;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  /** Receives output text (after the chunk was recorded); used for URL detection. */
  onOutput?: (text: string, run: EnvironmentRunSnapshot) => void;
  onExit?: (run: EnvironmentRunSnapshot) => void;
}

interface RunRecord {
  snapshot: EnvironmentRunSnapshot;
  child: ChildProcess | null;
  chunks: EnvironmentRunOutputChunk[];
  outputChars: number;
  truncated: boolean;
  nextSeq: number;
  outputEmitter: Emitter<EnvironmentRunOutputChunk> | null;
  cancelRequested: boolean;
  timedOut: boolean;
  timeoutTimer: ReturnType<typeof setTimeout> | null;
  exitWaiters: Array<(snapshot: EnvironmentRunSnapshot) => void>;
}

export interface EnvironmentShellCommand {
  file: string;
  args: string[];
}

export function resolveEnvironmentShell(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
): EnvironmentShellCommand {
  const shell = env.SHELL && isAbsolute(env.SHELL) ? env.SHELL : "/bin/sh";
  return { file: shell, args: ["-c", command] };
}

export class EnvironmentProcessRunner {
  // Derived runtime facts fence process admission; the runtime remains task-state authority.
  private readonly taskStates = new Map<string, EnvironmentActionTaskState>();

  private taskKey(state: Pick<EnvironmentActionTaskState, "workspacePath" | "workspaceIdentity" | "remoteSessionId" | "taskId">): string {
    return JSON.stringify([state.workspaceIdentity?.trim() || state.workspacePath, state.remoteSessionId ?? null, state.taskId]);
  }

  observeTaskState(state: EnvironmentActionTaskState): void {
    const key = this.taskKey(state);
    const previous = this.taskStates.get(key);
    if (previous && (state.turnSequence < previous.turnSequence ||
      (state.turnSequence === previous.turnSequence && state.turnId !== previous.turnId))) return;
    // A repeated active frame cannot undo settlement of the same turn.
    if (previous?.turnId === state.turnId && previous.settled && !state.settled) return;
    this.taskStates.set(key, { ...state });
    if (!state.settled) return;
    for (const record of this.runs.values()) {
      const owner = record.snapshot.actionOwner;
      if (record.snapshot.kind === "action" && record.snapshot.stopOnSettle &&
        record.snapshot.status === "running" && owner && this.taskKey(owner) === key &&
        (owner.turnSequence < state.turnSequence ||
          (owner.turnSequence === state.turnSequence && owner.turnId === state.turnId))) this.cancel(record.snapshot.runId);
    }
  }

  forgetTask(target: Pick<EnvironmentActionTaskState, "workspacePath" | "workspaceIdentity" | "remoteSessionId" | "taskId">): void {
    this.taskStates.delete(this.taskKey(target));
  }

  captureActionOwner(target: Pick<EnvironmentActionTaskState, "workspacePath" | "workspaceIdentity" | "remoteSessionId" | "taskId">): EnvironmentActionTaskState | undefined {
    const state = this.taskStates.get(this.taskKey(target));
    return state && !state.settled ? { ...state } : undefined;
  }

  private readonly runs = new Map<string, RunRecord>();
  private readonly changeEmitter = new Emitter<EnvironmentRunSnapshot>();
  readonly onDidChangeRun: Event<EnvironmentRunSnapshot> = this.changeEmitter.event;

  /** Returns the active run for the same workspace/kind/target, if any. */
  findActive(workspaceKey: string, kind: EnvironmentRunKind, targetId: string) {
    for (const record of this.runs.values()) {
      const s = record.snapshot;
      if (
        s.status === "running" &&
        s.workspaceKey === workspaceKey &&
        s.kind === kind &&
        s.targetId === targetId
      ) {
        return { ...s };
      }
    }
    return null;
  }

  start(input: StartEnvironmentRunInput): EnvironmentRunSnapshot {
    const active = this.list(input.workspaceKey).find((run) => run.status === "running" &&
      run.kind === input.kind && run.targetId === input.targetId &&
      JSON.stringify(run.actionOwner ?? null) === JSON.stringify(input.actionOwner ?? null));
    if (active) return active;
    const snapshot: EnvironmentRunSnapshot = {
      runId: randomUUID(),
      kind: input.kind,
      ...(input.actionOwner ? { actionOwner: { ...input.actionOwner }, stopOnSettle: input.stopOnSettle === true } : {}),
      targetId: input.targetId,
      name: input.name,
      command: input.command,
      cwd: input.cwd,
      workspaceKey: input.workspaceKey,
      workspacePath: input.workspacePath,
      ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
      status: "running",
      exitCode: null,
      startedAt: Date.now(),
    };
    const record: RunRecord = {
      snapshot,
      child: null,
      chunks: [],
      outputChars: 0,
      truncated: false,
      nextSeq: 0,
      outputEmitter: null,
      cancelRequested: false,
      timedOut: false,
      timeoutTimer: null,
      exitWaiters: [],
    };
    this.runs.set(snapshot.runId, record);
    this.pruneFinished();

    const shell = resolveEnvironmentShell(input.command, input.env);
    let child: ChildProcess;
    try {
      const detached = shouldSpawnInDetachedProcessGroup();
      // A dev server must not outlive the Host: the watchdog ends the run's process group when the
      // Host dies without stopping it (specs/process-lifecycle.md).
      const launch = detached
        ? wrapWithParentDeathWatchdog(shell.file, shell.args, { platform: process.platform })
        : { file: shell.file, args: shell.args, wrapped: false };
      child = spawn(launch.file, [...launch.args], {
        cwd: input.cwd,
        env: input.env,
        stdio: (launch.wrapped
          ? withParentDeathWatchdogStdio(["ignore", "pipe", "pipe"])
          : ["ignore", "pipe", "pipe"]) as ["ignore", "pipe", "pipe"],
        detached,
        windowsHide: true,
      });
      if (launch.wrapped) attachParentDeathWatchdog(child);
    } catch (error) {
      this.finish(record, { status: "failed", exitCode: null, error: errorMessage(error) });
      return { ...record.snapshot };
    }
    record.child = child;
    this.appendOutput(record, "system", `$ ${input.command}\n`);
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (text: string) => {
      this.appendOutput(record, "stdout", text);
      input.onOutput?.(text, { ...record.snapshot });
    });
    child.stderr?.on("data", (text: string) => {
      this.appendOutput(record, "stderr", text);
      input.onOutput?.(text, { ...record.snapshot });
    });
    child.once("error", (error) => {
      if (record.snapshot.status !== "running") return;
      this.appendOutput(record, "system", `Failed to start: ${error.message}\n`);
      this.finish(record, { status: "failed", exitCode: null, error: error.message });
      input.onExit?.({ ...record.snapshot });
    });
    child.once("close", (code, signal) => {
      if (record.snapshot.status !== "running") return;
      const status = record.timedOut
        ? "failed"
        : record.cancelRequested
          ? "cancelled"
          : code === 0
            ? "succeeded"
            : "failed";
      const error = record.timedOut ? "The run exceeded its time limit and was stopped." : undefined;
      this.appendOutput(
        record,
        "system",
        `\n[${status}${code !== null ? `, exit code ${code}` : ""}${signal ? `, ${signal}` : ""}]\n`,
      );
      this.finish(record, {
        status,
        exitCode: code,
        ...(signal ? { signal } : {}),
        ...(error ? { error } : {}),
      });
      input.onExit?.({ ...record.snapshot });
    });
    if (input.timeoutMs && input.timeoutMs > 0) {
      record.timeoutTimer = setTimeout(() => {
        record.timedOut = true;
        this.kill(record);
      }, input.timeoutMs);
      record.timeoutTimer.unref?.();
    }
    this.changeEmitter.fire({ ...snapshot });
    return { ...snapshot };
  }

  /** Updates mutable run metadata (the detected dev-server URL). */
  setUrl(runId: string, url: string): void {
    const record = this.runs.get(runId);
    if (!record || record.snapshot.url === url) return;
    record.snapshot.url = url;
    this.appendOutput(record, "system", `[Listening at ${url}]\n`);
    this.changeEmitter.fire({ ...record.snapshot });
  }

  cancel(runId: string): EnvironmentRunSnapshot | null {
    const record = this.runs.get(runId);
    if (!record) return null;
    if (record.snapshot.status === "running") {
      record.cancelRequested = true;
      this.appendOutput(record, "system", "\n[Stopping...]\n");
      this.kill(record);
    }
    return { ...record.snapshot };
  }

  get(runId: string): EnvironmentRunSnapshot | null {
    const record = this.runs.get(runId);
    return record ? { ...record.snapshot } : null;
  }

  list(workspaceKey?: string): EnvironmentRunSnapshot[] {
    return [...this.runs.values()]
      .filter((record) => !workspaceKey || record.snapshot.workspaceKey === workspaceKey)
      .map((record) => ({ ...record.snapshot }))
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  /** Process ids of the runs still running (row 3057: ports they hold are listed in the browser). */
  activePids(): number[] {
    const pids: number[] = [];
    for (const record of this.runs.values()) {
      const pid = record.child?.pid;
      if (record.snapshot.status === "running" && typeof pid === "number") pids.push(pid);
    }
    return pids;
  }

  getOutput(runId: string): EnvironmentRunOutput {
    const record = this.runs.get(runId);
    if (!record) return { runId, chunks: [], truncated: false };
    return { runId, chunks: record.chunks.map((chunk) => ({ ...chunk })), truncated: record.truncated };
  }

  onDynamicRunOutput(runId: string): Event<EnvironmentRunOutputChunk> {
    const record = this.runs.get(runId);
    if (!record) return new Emitter<EnvironmentRunOutputChunk>().event;
    record.outputEmitter ??= new Emitter<EnvironmentRunOutputChunk>();
    return record.outputEmitter.event;
  }

  waitForExit(runId: string, timeoutMs?: number): Promise<EnvironmentRunSnapshot | null> {
    const record = this.runs.get(runId);
    if (!record) return Promise.resolve(null);
    if (record.snapshot.status !== "running") return Promise.resolve({ ...record.snapshot });
    return new Promise((resolve) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const waiter = (snapshot: EnvironmentRunSnapshot) => {
        if (timer) clearTimeout(timer);
        resolve(snapshot);
      };
      record.exitWaiters.push(waiter);
      if (timeoutMs !== undefined) {
        timer = setTimeout(() => {
          record.exitWaiters = record.exitWaiters.filter((entry) => entry !== waiter);
          resolve({ ...record.snapshot });
        }, timeoutMs);
      }
    });
  }

  clearFinished(workspaceKey: string): void {
    for (const [runId, record] of this.runs) {
      if (record.snapshot.workspaceKey === workspaceKey && record.snapshot.status !== "running") {
        record.outputEmitter?.dispose();
        this.runs.delete(runId);
      }
    }
  }

  async disposeAllAndWait(): Promise<void> {
    const running = [...this.runs.values()].filter((r) => r.snapshot.status === "running");
    for (const record of running) {
      record.cancelRequested = true;
      this.kill(record);
    }
    await Promise.all(
      running.map((record) => this.waitForExit(record.snapshot.runId, FORCE_KILL_AFTER_MS + 2_000)),
    );
  }

  disposeAll(): void {
    for (const record of this.runs.values()) {
      if (record.snapshot.status === "running") {
        record.cancelRequested = true;
        this.kill(record);
      }
    }
  }

  private kill(record: RunRecord): void {
    const child = record.child;
    if (!child || child.exitCode !== null) return;
    terminateProcessTree(child, {
      forceAfterMs: FORCE_KILL_AFTER_MS,
      ...(shouldSpawnInDetachedProcessGroup() && child.pid ? { ownedProcessGroupId: child.pid } : {}),
    });
  }

  private appendOutput(
    record: RunRecord,
    stream: EnvironmentRunOutputChunk["stream"],
    text: string,
  ): void {
    if (!text) return;
    const chunk: EnvironmentRunOutputChunk = {
      runId: record.snapshot.runId,
      seq: record.nextSeq++,
      stream,
      text,
    };
    record.chunks.push(chunk);
    record.outputChars += text.length;
    while (record.outputChars > MAX_OUTPUT_CHARS_PER_RUN && record.chunks.length > 1) {
      const dropped = record.chunks.shift()!;
      record.outputChars -= dropped.text.length;
      record.truncated = true;
    }
    record.outputEmitter?.fire(chunk);
  }

  private finish(
    record: RunRecord,
    result: Pick<EnvironmentRunSnapshot, "status" | "exitCode" | "signal" | "error">,
  ): void {
    if (record.timeoutTimer) clearTimeout(record.timeoutTimer);
    record.timeoutTimer = null;
    record.snapshot = { ...record.snapshot, ...result, endedAt: Date.now() };
    this.changeEmitter.fire({ ...record.snapshot });
    const waiters = record.exitWaiters;
    record.exitWaiters = [];
    for (const waiter of waiters) waiter({ ...record.snapshot });
  }

  private pruneFinished(): void {
    const finished = [...this.runs.values()]
      .filter((record) => record.snapshot.status !== "running")
      .sort((a, b) => a.snapshot.startedAt - b.snapshot.startedAt);
    while (finished.length > MAX_FINISHED_RUNS) {
      const record = finished.shift()!;
      record.outputEmitter?.dispose();
      this.runs.delete(record.snapshot.runId);
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
