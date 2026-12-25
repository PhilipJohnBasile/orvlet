// One fresh retry of a user-denied action (specs/denied-action-retry.md). The session runtime owns
// one registry in memory: the permission flow records the user's explicit denials, the retry
// command consumes one entry and receives a one-use approval for a fresh call id, and the permission
// flow consumes that approval for exactly the recorded action. Nothing here is persisted, so a
// restart or a new agent process restores no retry authority.

import { createHash, randomUUID } from "node:crypto";

/** The latest denials a session keeps retryable; older ones are forgotten. */
export const DENIED_ACTION_RETRY_LIMIT = 32;
/** Fresh call ids of retries; a retry is never itself retryable. */
export const RETRY_TOOL_CALL_PREFIX = "retry_";
/** Recorded reason of a prompt the one-use retry approval answered. */
export const DENIED_ACTION_RETRY_APPROVAL_REASON = "Approved once: retry of a denied action";

export interface DeniedAction {
  toolCallId: string;
  toolName: string;
  /** The exact input the permission check evaluated (a JSON copy). */
  input: unknown;
  /** SHA-256 of the canonical JSON of `{ toolName, input }`. */
  actionDigest: string;
  deniedAt: number;
}

export interface AdmittedDeniedActionRetry extends DeniedAction {
  /** The fresh call id the retry runs under; its one-use approval is bound to it. */
  retryToolCallId: string;
}

export type DeniedActionRetryAdmission =
  | { ok: true; retry: AdmittedDeniedActionRetry }
  | { ok: false; reason: "unknown" | "changed" };

/** What the permission flow needs from the session's registry. */
export interface DeniedActionRetryPort {
  /** Records the user's explicit denial; undefined when the call cannot be retried. */
  record(toolCallId: string, toolName: string, input: unknown): DeniedAction | undefined;
  /**
   * Consumes the one-use approval of a retry call on first sight; true only when it belongs to
   * exactly this tool and input.
   */
  consumeApproval(toolCallId: string, toolName: string, input: unknown): boolean;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

/** SHA-256 (hex) of the action: the tool name and its input, keys sorted. */
export function deniedActionDigest(toolName: string, input: unknown): string {
  return createHash("sha256").update(canonicalJson({ toolName, input })).digest("hex");
}

export function isRetryToolCallId(toolCallId: string): boolean {
  return toolCallId.startsWith(RETRY_TOOL_CALL_PREFIX);
}

export class DeniedActionRegistry implements DeniedActionRetryPort {
  private readonly denied = new Map<string, DeniedAction>();
  private readonly approvals = new Map<string, { toolName: string; actionDigest: string }>();

  constructor(private readonly now: () => number = Date.now) {}

  record(toolCallId: string, toolName: string, input: unknown): DeniedAction | undefined {
    if (!toolCallId || isRetryToolCallId(toolCallId)) return undefined;
    let copy: unknown;
    try {
      copy = input === undefined ? undefined : JSON.parse(JSON.stringify(input));
    } catch {
      // An input that is not JSON cannot be replayed exactly; it is not retryable.
      return undefined;
    }
    const action: DeniedAction = {
      toolCallId,
      toolName,
      input: copy,
      actionDigest: deniedActionDigest(toolName, copy),
      deniedAt: this.now(),
    };
    this.denied.delete(toolCallId);
    this.denied.set(toolCallId, action);
    while (this.denied.size > DENIED_ACTION_RETRY_LIMIT) {
      const oldest = this.denied.keys().next().value;
      if (oldest === undefined) break;
      this.denied.delete(oldest);
    }
    return action;
  }

  /** The denial that a row may still retry, without consuming it. */
  peek(toolCallId: string): DeniedAction | undefined {
    return this.denied.get(toolCallId);
  }

  /**
   * Consumes the denial and grants one approval for a fresh call id. A digest that differs from the
   * recorded action is refused and consumes nothing.
   */
  admit(toolCallId: string, actionDigest: string): DeniedActionRetryAdmission {
    const action = this.denied.get(toolCallId);
    if (!action) return { ok: false, reason: "unknown" };
    if (action.actionDigest !== actionDigest) return { ok: false, reason: "changed" };
    this.denied.delete(toolCallId);
    const retryToolCallId = `${RETRY_TOOL_CALL_PREFIX}${randomUUID()}`;
    this.approvals.set(retryToolCallId, { toolName: action.toolName, actionDigest: action.actionDigest });
    return { ok: true, retry: { ...action, retryToolCallId } };
  }

  consumeApproval(toolCallId: string, toolName: string, input: unknown): boolean {
    const approval = this.approvals.get(toolCallId);
    if (!approval) return false;
    this.approvals.delete(toolCallId);
    return approval.toolName === toolName && approval.actionDigest === deniedActionDigest(toolName, input);
  }

  /** Drops an unused approval when its retry turn ends. */
  revokeApproval(retryToolCallId: string): void {
    this.approvals.delete(retryToolCallId);
  }

  hasApproval(retryToolCallId: string): boolean {
    return this.approvals.has(retryToolCallId);
  }
}
