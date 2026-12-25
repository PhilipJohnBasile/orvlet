// Existing session-entry persistence only; no run owner or task activation lives here.
import {
  REPAIR_RECEIPT_ENTRY_TYPE, repairReceiptSchema, repairHistoryQuerySchema,
  repairHistoryResultSchema, repairBoundaryQuerySchema, repairBoundaryResultSchema,
  type RepairReceipt, type RepairHistoryQuery, type RepairHistoryResult, type RepairPromptOwner,
  type RepairBoundaryQuery, type RepairBoundaryResult,
} from "@orvlet/shared";
import type { SessionId } from "@orvlet/contracts";
import type { V4SessionRecordView } from "../orvlet-protocol-v4/commands/types.js";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";
import { assertSessionNotDrivenElsewhere } from "../app/session-driver-lease.js";
import { sessionDriverLeaseOptionsFor } from "./session-terminal-handoff.js";

export function assertRepairOwner(
  context: OrvletProtocolAgentServerContext, record: V4SessionRecordView,
  owner: Pick<RepairPromptOwner, "logEpoch" | "branchGeneration">,
): void {
  context.assertServing?.();
  if (context.sessions.get(record.app.sessionId) !== record ||
      context.v4Gateway?.getRepairLogEpoch(record.app.sessionId) !== owner.logEpoch ||
      record.app.runtime.getRepairBoundary().branchGeneration !== owner.branchGeneration) {
    throw new Error("The repair task or conversation branch changed.");
  }
}
export function readRepairBoundary(context: OrvletProtocolAgentServerContext, raw: RepairBoundaryQuery): RepairBoundaryResult {
  const params = repairBoundaryQuerySchema.parse(raw);
  context.assertServing?.();
  const record = context.sessions.get(params.sessionId);
  if (!record || record.workspace.workspacePath !== params.workspace.workspacePath ||
      (record.workspace.workspaceIdentity?.trim() || record.workspace.workspacePath) !== params.workspace.workspaceKey) {
    throw new Error("The repair task is not active in this workspace.");
  }
  const logEpoch = context.v4Gateway?.getRepairLogEpoch(params.sessionId);
  if (!logEpoch) throw new Error("The repair task owner epoch is unavailable.");
  const boundary = record.app.runtime.getRepairBoundary();
  return repairBoundaryResultSchema.parse({ owner: { logEpoch, branchGeneration: boundary.branchGeneration }, busy: boundary.busy });
}

export async function persistRepairReceipt(
  context: OrvletProtocolAgentServerContext, record: V4SessionRecordView, value: RepairReceipt,
): Promise<{ receiptId: string; inserted: boolean }> {
  const receipt = repairReceiptSchema.parse(value);
  const assertCurrent = () => {
    context.assertServing?.();
    assertRepairOwner(context, record, receipt.owner);
    if (receipt.kind !== "finished" && record.app.runtime.getRepairBoundary().busy) throw new Error("The repair task is busy; its check history was not committed.");
    if (context.sessions.get(receipt.sessionId) !== record || record.app.sessionId !== receipt.sessionId ||
        record.workspace.workspacePath !== receipt.workspace.workspacePath ||
        (record.workspace.workspaceIdentity?.trim() || record.workspace.workspacePath) !== receipt.workspace.workspaceKey) {
      throw new Error("The repair task owner or workspace changed.");
    }
  };
  assertCurrent();
  const store = context.deps.sessionStore;
  if (!store?.appendSessionEntryOnce) throw new Error("This task store cannot persist immutable repair history.");
  if (record.persistence === "deferred") {
    await record.app.runtime.ensureSessionPersistedForExternalActivity(
      receipt.kind === "started" ? receipt.prompt : "", { traceContext: record.traceContext },
    );
    assertCurrent();
    record.persistence = "immediate";
  }
  const leaseOptions = sessionDriverLeaseOptionsFor(context);
  if (leaseOptions) await assertSessionNotDrivenElsewhere(leaseOptions, receipt.sessionId);
  assertCurrent();
  const inserted = await store.appendSessionEntryOnce({
    entry: {
      id: receipt.id, sessionID: receipt.sessionId as SessionId, type: REPAIR_RECEIPT_ENTRY_TYPE,
      touchSession: false, time: { created: receipt.observedAt, updated: receipt.observedAt }, data: receipt,
    },
    expectedDirectory: receipt.workspace.workspacePath,
    expectedWorkspaceKey: receipt.workspace.workspaceKey,
    expectedBranchGeneration: receipt.owner.branchGeneration,
  }, { assertCurrent });
  assertCurrent();
  return { receiptId: receipt.id, inserted };
}

/** A store read never resumes the session, acquires a turn, loads a provider or replays a receipt. */
export async function readRepairReceipts(
  context: OrvletProtocolAgentServerContext, raw: RepairHistoryQuery,
): Promise<RepairHistoryResult> {
  const params = repairHistoryQuerySchema.parse(raw);
  const store = context.deps.sessionStore;
  if (!store?.sessionEntries) throw new Error("This task store cannot read repair history.");
  const matches = async () => {
    context.assertServing?.();
    const session = await store.getSession(params.sessionId as SessionId);
    context.assertServing?.();
    if (!session || session.directory !== params.workspace.workspacePath ||
        (session.workspaceID?.trim() || session.directory) !== params.workspace.workspaceKey) {
      throw new Error("Repair history belongs to another task workspace.");
    }
  };
  await matches();
  const rows = await store.sessionEntries({ sessionID: params.sessionId as SessionId, type: REPAIR_RECEIPT_ENTRY_TYPE });
  await matches();
  const receipts = rows.map((row) => {
    const receipt = repairReceiptSchema.parse(row.data);
    if (row.id !== receipt.id || receipt.sessionId !== params.sessionId ||
        receipt.workspace.workspacePath !== params.workspace.workspacePath || receipt.workspace.workspaceKey !== params.workspace.workspaceKey) {
      throw new Error("The stored repair history has an invalid owner.");
    }
    return receipt;
  });
  return repairHistoryResultSchema.parse({ receipts: receipts.slice(-params.limit), hasMore: receipts.length > params.limit });
}
