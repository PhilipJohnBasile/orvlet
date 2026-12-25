import {
  ralphCheckStages, repairReceiptId, repairReceiptSchema, isTaskLoopActive,
  type RepairReceipt, type RepairSourceObservation, type RepairStageObservation, type TaskLoopStatus,
} from "@orvlet/shared";
import type { LoopRecord } from "./taskLoopRecord.js";
import type { TaskLoopReceiptPort } from "./taskLoopPorts.js";

/** Facts are owned by the existing manager record; this helper owns no runs or retry queue. */
export class RepairReceiptStep {
  constructor(private readonly port: TaskLoopReceiptPort, private readonly now: () => number,
    private readonly isCurrent: (record: LoopRecord) => boolean) {}

  private base(record: LoopRecord, suffix: string) {
    const snapshot = record.snapshot;
    return {
      version: 1 as const, id: repairReceiptId(snapshot.taskId, snapshot.loopId, suffix),
      runId: snapshot.loopId, sessionId: snapshot.taskId, iteration: snapshot.iteration,
      owner: record.repairOwner!,
      workspace: { workspacePath: snapshot.workspacePath, workspaceKey: snapshot.workspaceKey,
        ...(snapshot.workspaceIdentity?.trim() ? { workspaceIdentity: snapshot.workspaceIdentity.trim() } : {}) },
      observedAt: this.now(),
    };
  }
  private assertCurrent(record: LoopRecord, requireActive = false) {
    if (!this.isCurrent(record) || (requireActive && !isTaskLoopActive(record.snapshot.status))) {
      throw new Error("The repair loop owner changed or stopped before its history was saved.");
    }
  }
  private async append(record: LoopRecord, receipt: RepairReceipt): Promise<void> {
    const requireActive = receipt.kind !== "finished";
    this.assertCurrent(record, requireActive);
    await this.port.append(record.ref, repairReceiptSchema.parse(receipt), () => this.assertCurrent(record, requireActive));
    this.assertCurrent(record, requireActive);
  }
  async started(record: LoopRecord): Promise<void> {
    await this.append(record, { ...this.base(record, "started"), kind: "started",
      prompt: record.snapshot.prompt, maxIterations: record.snapshot.maxIterations,
      check: { command: record.snapshot.check!.command, timeoutMs: record.snapshot.check!.timeoutMs,
        stages: ralphCheckStages(record.snapshot.check!) } });
  }
  async assertReady(record: LoopRecord): Promise<void> {
    this.assertCurrent(record, true);
    const boundary = await this.port.readBoundary(record.ref);
    this.assertCurrent(record, true);
    const owner = record.repairOwner;
    if (!owner || boundary.busy || boundary.owner.logEpoch !== owner.logEpoch ||
        boundary.owner.branchGeneration !== owner.branchGeneration) {
      throw new Error("The repair task became busy or its conversation branch changed.");
    }
  }
  async observe(record: LoopRecord): Promise<RepairSourceObservation> {
    this.assertCurrent(record);
    await this.assertReady(record);
    const value = await this.port.observeSource(record.ref);
    await this.assertReady(record);
    this.assertCurrent(record);
    return value;
  }
  async checked(record: LoopRecord, sourceBefore: RepairSourceObservation, sourceAfter: RepairSourceObservation,
    stages: RepairStageObservation[]): Promise<Extract<RepairReceipt, { kind: "checked" }>> {
    const receipt: Extract<RepairReceipt, { kind: "checked" }> = {
      ...this.base(record, `checked:${record.snapshot.iteration}`), kind: "checked",
      phase: record.snapshot.iteration === 0 ? "initial" : "after-turn", sourceBefore, sourceAfter, stages,
    };
    await this.append(record, receipt);
    return receipt;
  }
  async finished(record: LoopRecord, status: TaskLoopStatus, reason: string): Promise<void> {
    if (status !== "passed" && status !== "finished" && status !== "check-failed" && status !== "stopped" && status !== "failed") {
      throw new Error("A repair terminal receipt requires a terminal outcome.");
    }
    await this.append(record, { ...this.base(record, "finished"), kind: "finished", status, reason });
  }
}
