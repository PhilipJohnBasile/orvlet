// The check step of a Ralph loop (specs/task-loops.md "Ralph check" and "Named verification
// stages"): approval as for the agent's Bash tool (every stage command is tested; the strictest
// decision wins), then the stages one after another in the command sandbox, then pass, or a
// follow-up naming the failing stage to the same task.
import {
  buildRalphFollowUp,
  buildRepairFollowUp,
  REPAIR_OUTPUT_TAIL_CHARS,
  type RepairStageObservation,
  type RepairSourceObservation,
  type RepairReceipt,
  ralphCheckStages,
  TASK_LOOP_OUTPUT_TAIL_CHARS,
  type RalphStageResult,
  type TaskLoopSnapshot,
  type TaskLoopStatus,
} from "@orvlet/shared";
import { decideRalphCheck, testStageRules } from "./ralphCheckApproval.js";
import type { TaskLoopCheckPort, TaskLoopTaskPort, TaskLoopTaskRef } from "./taskLoopPorts.js";
import type { LoopRecord } from "./taskLoopRecord.js";
import type { SuccessCheckResult } from "#src/recipes/successCheckRunner.js";
import type { RepairReceiptStep } from "./repairReceiptStep.js";
import { formatVerifiedFixReferences, type VerifiedFixMemory } from "./verifiedFixMemory.js";

export interface RalphCheckStepHost {
  checks: TaskLoopCheckPort;
  tasks: TaskLoopTaskPort;
  now: () => number;
  repair?: RepairReceiptStep;
  /** Opt-in verified repair memory (specs/verified-repair-memory.md); absent without receipts. */
  verifiedFixes?: VerifiedFixMemory;
  isActive(record: LoopRecord): boolean;
  update(record: LoopRecord, patch: Partial<TaskLoopSnapshot>): void;
  finish(record: LoopRecord, status: TaskLoopStatus, reason: string): void;
  /** Sends the next iteration with this content. */
  continueWith(record: LoopRecord, content: string): void;
  /** Budget and iteration limit after a failing check; true when the loop ended. */
  afterFailedCheck(record: LoopRecord): Promise<boolean>;
}

export class RalphCheckStep {
  constructor(private readonly host: RalphCheckStepHost) {}

  /** Refuses a loop that could never run its checks (Plan mode, deny rule, no sandbox, no approval). */
  async preflightOrThrow(ref: TaskLoopTaskRef, commands: readonly string[], dialogApproved: boolean): Promise<void> {
    const decision = decideRalphCheck({
      mode: await this.readMode(ref),
      rule: await testStageRules(commands, (command) => this.host.checks.testRule(ref, command)),
      dialogApproved,
    });
    if (decision.kind === "refuse") throw new Error(decision.reason);
    if (decision.kind === "needs-dialog") {
      throw new Error("Confirm the check command in the /ralph dialog before the loop starts.");
    }
    const sandbox = await this.host.checks.resolveSandbox(ref);
    if (!sandbox.ok) throw new Error(sandbox.reason);
  }

  private commandsOf(record: LoopRecord): string[] {
    return ralphCheckStages(record.snapshot.check!).map((stage) => stage.command);
  }

  /** After a successful loop turn: decide approval again, then run or wait for Run check. */
  async afterTurn(record: LoopRecord): Promise<void> {
    this.host.update(record, { status: "checking" });
    const decision = decideRalphCheck({
      mode: await this.readMode(record.ref),
      rule: await testStageRules(this.commandsOf(record), (command) => this.host.checks.testRule(record.ref, command)),
      dialogApproved: record.dialogApproved,
    });
    if (!this.host.isActive(record)) return;
    if (decision.kind === "refuse") {
      this.host.finish(record, "stopped", decision.reason);
      return;
    }
    if (decision.kind === "ask" || decision.kind === "needs-dialog") {
      this.host.update(record, { status: "check-approval" });
      return;
    }
    await this.run(record);
  }

  /**
   * Run check pressed while the loop waits in `check-approval`: approves this run only. The mode
   * and rules are decided again first, so a deny rule or Plan mode that appeared while the loop
   * waited still stops it.
   */
  async runApproved(record: LoopRecord): Promise<void> {
    if (record.snapshot.status !== "check-approval") return;
    this.host.update(record, { status: "checking" });
    const decision = decideRalphCheck({
      mode: await this.readMode(record.ref),
      rule: await testStageRules(this.commandsOf(record), (command) => this.host.checks.testRule(record.ref, command)),
      // The press is the user's answer to "ask" and to the dialog's question for this run.
      dialogApproved: true,
    });
    if (!this.host.isActive(record)) return;
    if (decision.kind === "refuse") {
      this.host.finish(record, "stopped", decision.reason);
      return;
    }
    await this.run(record);
  }

  private async readMode(ref: TaskLoopTaskRef): Promise<string | null> {
    try {
      return await this.host.tasks.readMode(ref);
    } catch {
      return null;
    }
  }

  private async run(record: LoopRecord): Promise<void> {
    const check = record.snapshot.check!;
    const named = Boolean(check.stages?.length);
    const stages = ralphCheckStages(check);
    const sandbox = await this.host.checks.resolveSandbox(record.ref).catch((error: unknown) => ({
      ok: false as const,
      reason: error instanceof Error ? error.message : String(error),
    }));
    if (!this.host.isActive(record)) return;
    if (!sandbox.ok) {
      this.host.finish(record, "failed", `The check could not run: ${sandbox.reason}`);
      return;
    }
    this.host.update(record, { check: { ...check, sandbox: sandbox.sandbox.label } });
    const results: RalphStageResult[] = stages.map((stage) => ({ name: stage.name, status: "not-run" }));
    const observations: RepairStageObservation[] = stages.map((stage) => ({ ...stage, status: "not-run",
      exitCode: null, durationMs: null, outputTail: "", stdoutTail: null, stderrTail: null,
      outputTruncated: false, stdoutTruncated: null, stderrTruncated: null, tool: null }));
    let sourceBefore: RepairSourceObservation | undefined;
    if (record.snapshot.repair) {
      try { sourceBefore = await this.host.repair!.observe(record); }
      catch (error) {
        if (this.host.isActive(record)) this.host.finish(record, "failed", `Repair source observations could not be read: ${String(error)}`);
        return;
      }
      if (!this.host.isActive(record)) return;
    }
    let failed: { index: number; exitCode: number | null; timedOut: boolean; output: string; durationMs: number } | undefined;
    let last = { exitCode: 0 as number | null, timedOut: false, output: "", durationMs: 0 };
    for (const [index, stage] of stages.entries()) {
      const abort = new AbortController();
      record.checkAbort = abort;
      const startedAt = this.host.now();
      let result: SuccessCheckResult;
      try {
        result = await this.host.checks.run({
          command: stage.command,
          cwd: record.ref.workspacePath,
          timeoutMs: check.timeoutMs,
          sandbox: sandbox.sandbox,
          signal: abort.signal,
        });
      } catch (error) {
        if (this.host.isActive(record)) {
          const what = named ? `The ${stage.name} stage` : "The check";
          this.host.finish(record, "failed", `${what} could not run: ${error instanceof Error ? error.message : String(error)}`);
        }
        return;
      } finally {
        record.checkAbort = null;
      }
      if (!this.host.isActive(record)) return;
      const durationMs = this.host.now() - startedAt;
      const passed = result.exitCode === 0 && !result.timedOut;
      results[index] = {
        name: stage.name,
        status: passed ? "passed" : result.timedOut ? "timed-out" : "failed",
        exitCode: result.exitCode,
        durationMs,
      };
      observations[index] = {
        ...stage, status: passed ? "passed" : result.timedOut ? "timed-out" : "failed",
        exitCode: result.exitCode, durationMs,
        outputTail: result.output.slice(-REPAIR_OUTPUT_TAIL_CHARS),
        stdoutTail: result.stdout?.slice(-REPAIR_OUTPUT_TAIL_CHARS) ?? null,
        stderrTail: result.stderr?.slice(-REPAIR_OUTPUT_TAIL_CHARS) ?? null,
        outputTruncated: Boolean(result.outputTruncated) || result.output.length > REPAIR_OUTPUT_TAIL_CHARS,
        stdoutTruncated: result.stdout === undefined ? null : Boolean(result.stdoutTruncated) || result.stdout.length > REPAIR_OUTPUT_TAIL_CHARS,
        stderrTruncated: result.stderr === undefined ? null : Boolean(result.stderrTruncated) || result.stderr.length > REPAIR_OUTPUT_TAIL_CHARS,
        tool: result.tool ? { ...result.tool, shellDigest: null, launchDigest: null, commandToolsDigest: null,
          unavailable: "The runner observes launch paths, not executable bytes or the command's resolved tools." } : null,
      };
      last = { exitCode: result.exitCode, timedOut: result.timedOut, output: result.output, durationMs };
      if (!passed) {
        failed = { index, ...last };
        break;
      }
    }
    let receipt: Extract<RepairReceipt, { kind: "checked" }> | undefined;
    if (record.snapshot.repair) {
      try {
        const sourceAfter = await this.host.repair!.observe(record);
        if (!this.host.isActive(record)) return;
        receipt = await this.host.repair!.checked(record, sourceBefore!, sourceAfter, observations);
      } catch (error) {
        if (this.host.isActive(record)) this.host.finish(record, "failed", `Repair check history could not be saved: ${String(error)}`);
        return;
      }
      if (!this.host.isActive(record)) return;
      if (receipt.phase === "initial") record.repairInitialReceipt = receipt;
    }
    const shown = failed ?? last;
    const history = record.snapshot.history.map((entry, index, all) =>
      index === all.length - 1
        ? {
            ...entry,
            check: {
              exitCode: shown.exitCode,
              timedOut: shown.timedOut,
              outputTail: shown.output.slice(-TASK_LOOP_OUTPUT_TAIL_CHARS),
              durationMs: results.reduce((total, result) => total + (result.durationMs ?? 0), 0),
              ...(named ? { stages: results } : {}),
            },
          }
        : entry,
    );
    this.host.update(record, record.snapshot.repair && record.snapshot.iteration === 0
      ? { initialCheck: { exitCode: shown.exitCode, timedOut: shown.timedOut,
        outputTail: shown.output.slice(-TASK_LOOP_OUTPUT_TAIL_CHARS),
        durationMs: results.reduce((total, result) => total + (result.durationMs ?? 0), 0),
        ...(named ? { stages: results } : {}) } }
      : { history });
    const n = record.snapshot.iteration;
    const iterations = `${n} ${n === 1 ? "iteration" : "iterations"}`;
    if (!failed) {
      if (receipt?.phase === "after-turn" && record.repairInitialReceipt) await this.rememberFix(record, record.repairInitialReceipt, receipt);
      if (!this.host.isActive(record)) return;
      this.host.finish(
        record,
        "passed",
        named ? `All ${stages.length} verification stages passed after ${iterations}.` : `The check passed after ${iterations}.`,
      );
      return;
    }
    if (await this.host.afterFailedCheck(record)) return;
    const stage = stages[failed.index]!;
    this.host.continueWith(
      record,
      receipt ? await this.repairFollowUp(record, receipt) : buildRalphFollowUp({
        command: stage.command,
        exitCode: failed.exitCode,
        timedOut: failed.timedOut,
        output: failed.output,
        iteration: record.snapshot.iteration,
        maxIterations: record.snapshot.maxIterations,
        ...(named ? { stage: { name: stage.name, results } } : {}),
      }),
    );
  }

  /** The repair follow-up, with remembered verified repairs after a failed initial check. */
  private async repairFollowUp(record: LoopRecord, receipt: Extract<RepairReceipt, { kind: "checked" }>): Promise<string> {
    const followUp = buildRepairFollowUp(record.snapshot.prompt, receipt);
    if (receipt.phase !== "initial" || !this.host.verifiedFixes) return followUp;
    try {
      const recalled = await this.host.verifiedFixes.recall(receipt);
      if (!recalled.enabled) return followUp;
      this.host.verifiedFixes.logger?.info?.("Verified repair memory recall", { loopId: record.snapshot.loopId, references: recalled.references.length, refused: recalled.refused });
      const references = formatVerifiedFixReferences(recalled.references);
      return references ? `${followUp}\n\n${references}` : followUp;
    } catch (error) {
      this.host.verifiedFixes.logger?.warn("Verified repair memory recall failed", { loopId: record.snapshot.loopId, error: error instanceof Error ? error.message : String(error) });
      return followUp;
    }
  }

  /** Admission after the verifying check passed; never changes the loop's outcome. */
  private async rememberFix(record: LoopRecord, initial: Extract<RepairReceipt, { kind: "checked" }>, verified: Extract<RepairReceipt, { kind: "checked" }>): Promise<void> {
    const memory = this.host.verifiedFixes;
    if (!memory) return;
    try {
      const outcome = await memory.admit(record.ref, initial, verified, () => {
        if (!this.host.isActive(record)) throw new Error("The repair loop owner changed before the fix was remembered.");
      });
      memory.logger?.info?.("Verified repair memory admission", { loopId: record.snapshot.loopId, ...outcome });
    } catch (error) {
      memory.logger?.warn("Verified repair memory admission failed", { loopId: record.snapshot.loopId, error: error instanceof Error ? error.message : String(error) });
    }
  }
}
