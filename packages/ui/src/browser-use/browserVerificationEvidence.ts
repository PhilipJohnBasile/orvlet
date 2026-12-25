import { browserVerificationReceiptSchema, type BrowserVerificationReceipt } from "@orvlet/shared";
import type { TaskChatToolCall } from "@/lib/taskChatMessageTypes.js";

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

/** Canonical display metadata survives output budgets; never scan input, logs or agent values. */
export function readBrowserVerificationEvidence(toolCall: TaskChatToolCall): BrowserVerificationReceipt[] {
  const raw = record(toolCall.raw);
  const display = record(raw?.display) ?? record(record(raw?.metadata)?.display);
  if (display?.kind !== "node_repl_images" || !Array.isArray(display.verifications)) return [];
  const receipts: BrowserVerificationReceipt[] = [];
  for (const value of display.verifications.slice(0, 20)) {
    const parsed = browserVerificationReceiptSchema.safeParse(value);
    if (parsed.success) receipts.push(Object.freeze(parsed.data));
  }
  return receipts;
}

export interface BrowserVerificationOwner {
  workspacePath?: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  taskId?: string;
}

export function browserVerificationOwnerMatches(check: BrowserVerificationReceipt, owner: BrowserVerificationOwner | null): boolean {
  return Boolean(owner?.taskId && owner.taskId === check.sessionId &&
    (owner.workspaceIdentity?.trim() || owner.workspacePath) === check.workspaceKey &&
    (owner.remoteSessionId ?? "") === (check.remoteSessionId ?? ""));
}
