// Audit log recording (specs/audit-log.md): tool approval decisions and tool outcomes of a session
// are appended to the session store's hash-chained audit log. Only the tool name, the outcome and a
// digest of the input are kept; the input itself stays in the transcript.

import { createHash } from "node:crypto";
import {
  SessionEventType,
  type AuditEntryInput,
  type AuditLogPort,
  type SessionEvent,
} from "@orvlet/contracts";
import type { AgentRuntimeInternal } from "../internal.js";

const pendingCalls = new WeakMap<AgentRuntimeInternal, Map<string, { toolName: string; inputDigest?: string }>>();
const MAX_PENDING = 2_000;

function auditLogFor(runtime: AgentRuntimeInternal): AuditLogPort | undefined {
  // Temporary chats leave no trace (specs/temporary-chat.md).
  if (runtime.config.ephemeral === true) return undefined;
  const candidate = runtime.sessionStore as Partial<AuditLogPort> | undefined;
  return candidate?.appendAuditEntry ? (candidate as AuditLogPort) : undefined;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

/** SHA-256 (hex) of the input's canonical JSON (keys sorted). */
export function auditInputDigest(input: unknown): string {
  return createHash("sha256").update(canonicalJson(input)).digest("hex");
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export async function recordAuditFromEvent(runtime: AgentRuntimeInternal, event: SessionEvent): Promise<void> {
  const log = auditLogFor(runtime);
  if (!log) return;
  const payload = (event.payload ?? {}) as Record<string, unknown>;
  const toolCallId = string(payload.toolCallId);
  if (!toolCallId) return;
  let calls = pendingCalls.get(runtime);
  if (!calls) {
    calls = new Map();
    pendingCalls.set(runtime, calls);
  }
  if (event.type === SessionEventType.ToolCallScheduled) {
    if (calls.size >= MAX_PENDING) calls.delete(calls.keys().next().value as string);
    calls.set(toolCallId, {
      toolName: string(payload.toolName) ?? "unknown",
      inputDigest: auditInputDigest(payload.input),
    });
    return;
  }
  let entry: Pick<AuditEntryInput, "kind" | "outcome" | "toolName"> | undefined;
  const known = calls.get(toolCallId);
  const toolName = string(payload.toolName) ?? known?.toolName ?? "unknown";
  if (event.type === SessionEventType.PermissionResolved) {
    entry = { kind: "approval", toolName, outcome: payload.decision === "deny" ? "denied" : "allowed" };
  } else if (event.type === SessionEventType.PermissionDenied) {
    entry = { kind: "approval", toolName, outcome: "denied" };
  } else if (event.type === SessionEventType.ToolCallResult) {
    entry = { kind: "execution", toolName, outcome: "completed" };
    calls.delete(toolCallId);
  } else if (event.type === SessionEventType.ToolCallError) {
    const errorType = string((payload.error as Record<string, unknown> | undefined)?.type) ?? "";
    entry = { kind: "execution", toolName, outcome: errorType.includes("cancel") ? "cancelled" : "failed" };
    calls.delete(toolCallId);
  }
  if (!entry) return;
  const identity = runtime.config.workspaceIdentity?.toString().trim();
  try {
    const appended = await log.appendAuditEntry({
      ...entry,
      time: event.timestamp instanceof Date ? event.timestamp.getTime() : Date.now(),
      sessionId: String(runtime.sessionId),
      toolCallId,
      workspacePath: runtime.workspaceRoot,
      workspaceIdentity: identity || runtime.workspaceRoot,
      ...(runtime.config.remoteSessionId ? { remoteSessionId: runtime.config.remoteSessionId } : {}),
      ...(known?.inputDigest ? { inputDigest: known.inputDigest } : {}),
    });
    if (appended?.unsignedReason) {
      // Stored chained but unsigned: the Host's Secure Enclave key could not sign it, and no other
      // key is used instead (specs/audit-log-secure-enclave-v153.md). Verify will show the gap.
      runtime.logger?.warn("Audit log entry could not be signed", {
        event: "audit_log.sign_failed",
        module: "core.runtime",
        errorMessage: appended.unsignedReason,
        toolCallId,
      });
    }
  } catch (error) {
    // The audit log never blocks a tool; a failed append is logged without tool data.
    runtime.logger?.warn("Audit log append failed", {
      event: "audit_log.append_failed",
      module: "core.runtime",
      errorMessage: error instanceof Error ? error.message : String(error),
      toolCallId,
    });
  }
}
