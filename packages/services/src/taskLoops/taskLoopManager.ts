// The task loop owner (specs/task-loops.md): /loop, /heartbeat and /ralph in the Local Host. One
// owner: this manager holds every loop's state; the UI only projects its snapshots.
import { randomUUID } from "node:crypto";
import { Emitter, type Event } from "@orvlet/rpc";
import {
  buildHeartbeatPrompt,
  isTaskLoopActive,
  isUsageLimitFailure,
  parseHeartbeatReply,
  ralphCheckStages,
  resolveHeartbeatDelay,
  TASK_LOOP_ERROR_STREAK_LIMIT,
  TASK_LOOP_HISTORY_LIMIT,
  type OrvletStreamEvent,
  type StartTaskLoopRequest,
  type TaskLoopIteration,
  type TaskLoopSnapshot,
  type TaskLoopStatus,
  type TraceId,
} from "@orvlet/shared";
import type { OrvletTaskTerminalOutcome } from "#src/session/orvletTaskService.js";
import { realTaskLoopTimers, type TaskLoopCheckPort, type TaskLoopTaskPort, type TaskLoopTimers } from "./taskLoopPorts.js";
import { validateTaskLoopCommand } from "./taskLoopValidation.js";
import {
  copyLoopSnapshots, createLoopRecord, createLoopTaskRef, errorMessage, isLoopOwnOutcome,
  loopUsageSpent, nextLoopSnapshot, patchLoopHistory, type LoopRecord,
} from "./taskLoopRecord.js";
import { RalphCheckStep } from "./ralphCheckStep.js";
import { RepairReceiptStep } from "./repairReceiptStep.js";
import type { TaskLoopReceiptPort } from "./taskLoopPorts.js";

const MAX_FINISHED_LOOPS = 50;

export interface TaskLoopManagerOptions {
  tasks: TaskLoopTaskPort;
  checks: TaskLoopCheckPort;
  timers?: TaskLoopTimers;
  receipts?: TaskLoopReceiptPort;
  verifiedFixes?: import("./verifiedFixMemory.js").VerifiedFixMemory; // Opt-in, used only with receipts (specs/verified-repair-memory.md).
  now?: () => number;
  logger?: {
    warn(message: string, details?: Record<string, unknown>): void;
    info?(message: string, details?: Record<string, unknown>): void;
  };
}

export class TaskLoopManager {
  private readonly loops = new Map<string, LoopRecord>();
  private readonly changeEmitter = new Emitter<TaskLoopSnapshot>();
  readonly onDidChangeLoop: Event<TaskLoopSnapshot> = this.changeEmitter.event;
  private readonly timers: TaskLoopTimers;
  private readonly now: () => number;
  private readonly ralph: RalphCheckStep;
  private readonly repair?: RepairReceiptStep;

  constructor(private readonly options: TaskLoopManagerOptions) {
    this.timers = options.timers ?? realTaskLoopTimers;
    this.now = options.now ?? Date.now;
    if (options.receipts) this.repair = new RepairReceiptStep(options.receipts, this.now, (record) => this.isCurrent(record));
    this.ralph = new RalphCheckStep({
      ...(this.repair ? { repair: this.repair, ...(options.verifiedFixes ? { verifiedFixes: options.verifiedFixes } : {}) } : {}),
      checks: options.checks,
      tasks: options.tasks,
      now: this.now,
      isActive: (record) => this.isActive(record),
      update: (record, patch) => this.update(record, patch),
      finish: (record, status, reason) => this.finish(record, status, reason),
      continueWith: (record, content) => {
        record.nextContent = content;
        void this.dispatch(record);
      },
      afterFailedCheck: (record) => this.stopForBudgetOrLimit(record),
    });
  }

  list(workspaceKey?: string): TaskLoopSnapshot[] {
    return copyLoopSnapshots(this.loops.values(), workspaceKey);
  }

  async start(request: StartTaskLoopRequest & { workspaceKey: string }): Promise<TaskLoopSnapshot> {
    const invalid = validateTaskLoopCommand(request.command);
    if (invalid) throw new Error(invalid);
    this.assertNoActiveLoop(request.taskId);
    const ref = createLoopTaskRef(request);
    const command = request.command;
    if (command.kind === "ralph" && command.repair && !this.repair) {
      throw new Error("Repair needs a task store that can retain its observed check history.");
    }
    const dialogApproved = command.kind === "ralph" && request.approvedCheckCommand === command.check.command;
    if (command.kind === "ralph") {
      const commands = ralphCheckStages(command.check).map((stage) => stage.command);
      await this.ralph.preflightOrThrow(ref, commands, dialogApproved);
    }
    let usageBaseline: LoopRecord["usageBaseline"];
    if (command.budget) {
      try {
        usageBaseline = await this.options.tasks.readUsage(ref);
      } catch (error) {
        throw new Error(`The loop's budget could not be checked (${errorMessage(error)}).`);
      }
    }
    let repairOwner: LoopRecord["repairOwner"];
    if (command.kind === "ralph" && command.repair) {
      const boundary = await this.options.receipts!.readBoundary(ref);
      if (boundary.busy) throw new Error("Repair needs an idle task; finish or stop its current work first.");
      repairOwner = boundary.owner;
    }
    // Checked again after the awaits above: a second start for the same task may have won the race.
    this.assertNoActiveLoop(request.taskId);
    const loopId = randomUUID();
    const startedAt = this.now();
    const record = createLoopRecord(request, command, ref, {
      loopId, startedAt, dialogApproved, usageBaseline, repairOwner,
    });
    this.loops.set(loopId, record);
    this.prune();
    // Subscribe before the first send so a fast turn cannot finish unobserved.
    record.subscriptions.push(
      this.options.tasks.onTaskEvent(ref)((event) => this.handleEvent(record, event)),
      this.options.tasks.onTerminalOutcome(request.taskId)((outcome) => void this.handleOutcome(record, outcome)),
      this.options.tasks.onPendingInteraction(ref)((pending) => this.handlePendingInteraction(record, pending)),
    );
    this.fire(record);
    if (record.snapshot.repair) {
      // Expose Stop while the existing encrypted writer or initial command is pending. A completed
      // start fact is still required before any check; returning this snapshot is not a store ACK.
      void this.startRepair(record);
    } else await this.dispatch(record);
    return structuredClone(record.snapshot);
  }

  private async startRepair(record: LoopRecord): Promise<void> {
    try {
      await this.repair!.started(record);
    } catch (error) {
      if (this.isActive(record)) this.finish(record, "failed", `Repair history could not be started: ${errorMessage(error)}`);
      return;
    }
    if (!this.isActive(record)) return;
    try { await this.ralph.afterTurn(record); }
    catch (error) {
      if (this.isActive(record)) this.finish(record, "failed", `The initial repair check failed: ${errorMessage(error)}`);
    }
  }

  private assertNoActiveLoop(taskId: string): void {
    for (const existing of this.loops.values()) {
      if (existing.snapshot.taskId === taskId && this.isActive(existing)) {
        throw new Error("This task already has a loop. Stop it first.");
      }
    }
  }

  stop(loopId: string): TaskLoopSnapshot | null {
    const record = this.loops.get(loopId);
    if (!record) return null;
    if (this.isActive(record)) this.finish(record, "stopped", "You stopped the loop.");
    return structuredClone(record.snapshot);
  }

  approveCheck(loopId: string): TaskLoopSnapshot | null {
    const record = this.loops.get(loopId);
    if (!record) return null;
    if (record.snapshot.status === "check-approval") void this.ralph.runApproved(record);
    return structuredClone(record.snapshot);
  }

  disposeAll(): void {
    for (const record of this.loops.values()) {
      if (this.isActive(record)) this.finish(record, "stopped", "Orvlet closed before the loop finished.");
    }
  }

  // ---- Iterations ----

  private async dispatch(record: LoopRecord): Promise<void> {
    if (!this.isActive(record)) return;
    this.clearTimer(record);
    if (record.foreignTurnOpen) {
      this.update(record, { status: "waiting-for-task", nextRunAt: undefined });
      return;
    }
    if (record.snapshot.repair) {
      try { await this.repair!.assertReady(record); }
      catch (error) {
        if (this.isActive(record)) this.finish(record, "stopped", errorMessage(error));
        return;
      }
      if (!this.isActive(record)) return;
    }
    const snapshot = record.snapshot;
    const n = snapshot.iteration + 1;
    record.currentInputId = `loop:${snapshot.loopId}:${n}`;
    record.lastErrorCode = undefined;
    record.ownTurnOpen = false;
    const iteration: TaskLoopIteration = { n, startedAt: this.now() };
    const history = [...snapshot.history, iteration].slice(-TASK_LOOP_HISTORY_LIMIT);
    this.update(record, { status: "running", iteration: n, history, nextRunAt: undefined });
    const content =
      snapshot.kind === "heartbeat"
        ? buildHeartbeatPrompt({ prompt: snapshot.prompt, iteration: n, now: this.now(), bounds: snapshot.bounds! })
        : (record.nextContent ?? snapshot.prompt);
    try {
      await this.options.tasks.sendPrompt({
        taskId: snapshot.taskId,
        traceId: record.currentInputId as TraceId,
        content,
        clientMode: "desktop-continuous",
        ...(record.repairOwner ? { repairOwner: { ...record.repairOwner, runId: snapshot.loopId } } : {}),
      });
    } catch (error) {
      if (record.snapshot.repair) {
        // A refused or uncertain admission must not retry a repair into a foreign turn.
        if (this.isActive(record)) this.finish(record, "stopped", `The repair message could not be sent: ${errorMessage(error)}`);
      } else await this.endIteration(record, { outcome: "failed", error: `The message could not be sent: ${errorMessage(error)}` });
    }
  }

  private handleEvent(record: LoopRecord, event: OrvletStreamEvent): void {
    if (!this.isActive(record)) return;
    const own = event.inputId !== undefined && event.inputId === record.currentInputId;
    if (event.type === "task_run_started" || event.type === "permission_request" || event.type === "elicitation_request") {
      this.options.logger?.info?.("Loop observed a task event", { loopId: record.snapshot.loopId, type: event.type, own });
    }
    switch (event.type) {
      case "task_run_started":
        if (!event.inputId) return;
        record.lastStartedInputId = event.inputId;
        if (own) record.ownTurnOpen = true;
        else {
          record.foreignTurnOpen = true;
          if (record.snapshot.repair) this.finish(record, "stopped", "A different task turn started; repair stopped without taking it over.");
        }
        return;
      case "permission_request":
      case "elicitation_request":
        // Stream requests usually carry no input id; while the loop is `running` its turn is the only one.
        if (!own && !(event.inputId === undefined && (record.ownTurnOpen || record.snapshot.status === "running"))) return;
        record.pendingApprovals.add(event.requestId);
        if (record.snapshot.status === "running") this.update(record, { status: "waiting-for-approval" });
        return;
      case "permission_response":
      case "elicitation_response":
        if (!record.pendingApprovals.delete(event.requestId)) return;
        if (record.pendingApprovals.size === 0 && record.snapshot.status === "waiting-for-approval") {
          this.update(record, { status: "running" });
        }
        return;
      case "task_error":
        if (own && event.code) record.lastErrorCode = event.code;
        return;
      default:
        return;
    }
  }

  /** The loop's turn is the only turn running while the loop is `running` (busy tasks wait). */
  private handlePendingInteraction(record: LoopRecord, pending: boolean): void {
    const status = record.snapshot.status;
    if (pending && status === "running") this.update(record, { status: "waiting-for-approval" });
    else if (!pending && status === "waiting-for-approval" && record.pendingApprovals.size === 0) {
      this.update(record, { status: "running" });
    }
  }

  private async handleOutcome(record: LoopRecord, outcome: OrvletTaskTerminalOutcome): Promise<void> {
    if (!this.isActive(record)) return;
    const status = record.snapshot.status;
    const awaitingTurn = status === "running" || status === "waiting-for-approval";
    if (!awaitingTurn || !isLoopOwnOutcome(record, outcome)) {
      if (outcome.inputId !== record.currentInputId) {
        record.foreignTurnOpen = false;
        if (record.snapshot.status === "waiting-for-task") void this.dispatch(record);
      }
      return;
    }
    const stopped = outcome.outcome === "stopped" || outcome.interrupted === true;
    await this.endIteration(record, {
      outcome: stopped ? "stopped" : outcome.outcome,
      ...(outcome.error ? { error: outcome.error } : {}),
    });
  }

  private async endIteration(
    record: LoopRecord,
    result: { outcome: "succeeded" | "failed" | "stopped"; error?: string },
  ): Promise<void> {
    record.ownTurnOpen = false;
    record.pendingApprovals.clear();
    this.patchIteration(record, { endedAt: this.now(), outcome: result.outcome, ...(result.error ? { error: result.error } : {}) });
    if (result.outcome === "stopped") {
      this.finish(record, "stopped", "The turn was stopped.");
      return;
    }
    if (result.outcome === "failed") {
      if (isUsageLimitFailure({ code: record.lastErrorCode, error: result.error })) {
        this.finish(record, "failed", `Stopped: the provider reported a usage limit (${result.error ?? record.lastErrorCode}).`);
        return;
      }
      const streak = record.snapshot.errorStreak + 1;
      this.update(record, { errorStreak: streak });
      if (streak >= TASK_LOOP_ERROR_STREAK_LIMIT) {
        this.finish(record, "failed", `Stopped after ${streak} failed iterations in a row: ${result.error ?? "the turn failed"}.`);
        return;
      }
    } else {
      this.update(record, { errorStreak: 0 });
    }
    if (record.snapshot.kind === "ralph") {
      if (result.outcome === "failed") {
        if (await this.stopForBudgetOrLimit(record)) return;
        void this.dispatch(record);
        return;
      }
      await this.ralph.afterTurn(record);
      return;
    }
    if (await this.stopForBudgetOrLimit(record)) return;
    const delay = await this.nextDelay(record, result.outcome === "succeeded");
    if (delay === null) return;
    this.schedule(record, delay);
  }

  /** Budget, then the iteration limit (specs/task-loops.md "Stop conditions" 5 and 6). */
  private async stopForBudgetOrLimit(record: LoopRecord): Promise<boolean> {
    if (!this.isActive(record)) return true;
    const { budget, iteration, maxIterations, kind } = record.snapshot;
    if (budget && record.usageBaseline) {
      let usage;
      try {
        usage = await this.options.tasks.readUsage(record.ref);
      } catch (error) {
        if (this.isActive(record)) {
          this.finish(record, "stopped", `Stopped: the budget could not be checked (${errorMessage(error)}).`);
        }
        return true;
      }
      // The user may have stopped the loop during the read: it must stay stopped, not be finished
      // again or scheduled for another iteration.
      if (!this.isActive(record)) return true;
      const spent = loopUsageSpent(usage, record.usageBaseline);
      this.update(record, { spent });
      if (budget.tokens !== undefined && spent.tokens >= budget.tokens) {
        this.finish(record, "stopped", `Stopped: the loop's token budget (${budget.tokens}) is used up.`);
        return true;
      }
      if (budget.costUsd !== undefined && spent.costUsd !== null && spent.costUsd >= budget.costUsd) {
        this.finish(record, "stopped", `Stopped: the loop's cost budget ($${budget.costUsd}) is used up.`);
        return true;
      }
    }
    if (iteration >= maxIterations) {
      if (kind === "ralph") this.finish(record, "check-failed", `The check still fails after ${iteration} iterations.`);
      else this.finish(record, "finished", `Finished ${iteration} ${iteration === 1 ? "iteration" : "iterations"}.`);
      return true;
    }
    return false;
  }

  private async nextDelay(record: LoopRecord, succeeded: boolean): Promise<number | null> {
    const { kind, intervalMs, bounds } = record.snapshot;
    if (kind === "interval") return intervalMs!;
    if (!succeeded) return bounds!.minMs;
    let reply = null;
    try {
      reply = parseHeartbeatReply(await this.options.tasks.readLastAssistantText(record.ref));
    } catch (error) {
      this.options.logger?.warn("Heartbeat reply could not be read", { loopId: record.snapshot.loopId, error: errorMessage(error) });
    }
    if (!this.isActive(record)) return null;
    if (reply?.done) {
      this.finish(record, "finished", "The agent said the work is done.");
      return null;
    }
    const delay = resolveHeartbeatDelay(reply, bounds!);
    this.patchIteration(record, { nextDelayMs: delay });
    return delay;
  }

  private schedule(record: LoopRecord, delayMs: number): void {
    this.clearTimer(record);
    this.update(record, { status: "waiting", nextRunAt: this.now() + delayMs });
    record.timer = this.timers.setTimeout(() => {
      record.timer = null;
      void this.dispatch(record);
    }, delayMs);
  }

  // ---- State ----

  private isActive(record: LoopRecord): boolean {
    return this.loops.get(record.snapshot.loopId) === record && isTaskLoopActive(record.snapshot.status);
  }

  private isCurrent(record: LoopRecord): boolean {
    if (this.loops.get(record.snapshot.loopId) !== record) return false;
    // Insertion order, not a timestamp, fences a stopped owner's delayed receipt after replacement.
    const latest = [...this.loops.values()].filter((entry) => entry.snapshot.taskId === record.snapshot.taskId).at(-1);
    return latest === record;
  }

  private clearTimer(record: LoopRecord): void {
    if (record.timer !== null) this.timers.clearTimeout(record.timer);
    record.timer = null;
  }

  private patchIteration(record: LoopRecord, patch: Partial<TaskLoopIteration>): void {
    this.update(record, { history: patchLoopHistory(record.snapshot.history, patch) });
  }

  private update(record: LoopRecord, patch: Partial<TaskLoopSnapshot>): void {
    record.snapshot = nextLoopSnapshot(record.snapshot, patch, () => this.now());
    this.fire(record);
  }

  private finish(record: LoopRecord, status: TaskLoopStatus, reason: string): void {
    this.clearTimer(record);
    record.checkAbort?.abort();
    record.checkAbort = null;
    for (const subscription of record.subscriptions) subscription.dispose();
    record.subscriptions = [];
    this.update(record, { status, stopReason: reason, nextRunAt: undefined });
    if (record.snapshot.repair && this.repair && !record.terminalReceipt) {
      record.terminalReceipt = this.repair.finished(record, status, reason).catch((error: unknown) => {
        if (!this.isCurrent(record)) return;
        const receiptError = `Repair history could not be saved: ${errorMessage(error)}`;
        record.receiptError = receiptError;
        // A missing terminal fact is visible and history stays inert; there is no hidden retry.
        this.update(record, { receiptError });
      });
    }
  }

  private fire(record: LoopRecord): void {
    this.changeEmitter.fire(structuredClone(record.snapshot));
  }

  private prune(): void {
    const finished = [...this.loops.values()].filter((record) => !this.isActive(record));
    for (const record of finished.slice(0, Math.max(0, finished.length - MAX_FINISHED_LOOPS))) {
      this.loops.delete(record.snapshot.loopId);
    }
  }
}

export { errorMessage } from "./taskLoopRecord.js";
