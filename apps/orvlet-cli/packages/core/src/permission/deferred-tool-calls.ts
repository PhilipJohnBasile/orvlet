// Deferred tool calls (specs/sdk-host-control.md, row 1828). A PreToolUse hook that answers `defer`
// stops a headless or SDK run at the call. The call is recorded here and stored with the session;
// a person later allows or denies it; the resumed run tells the model the decision, and the decision
// is applied exactly once to the same tool call (same tool, same input). Nothing here approves
// anything by itself: an allowed call still goes through every other hook, rule and approval.
import { createHash } from "node:crypto";

export type DeferredToolStatus = "pending" | "allowed" | "denied" | "resumed";

export interface DeferredToolCall {
  toolCallId: string;
  toolName: string;
  /** The exact input the hook saw (a JSON copy). */
  input: unknown;
  /** SHA-256 of the canonical JSON of `{ toolName, input }`. */
  digest: string;
  deferredAt: number;
  /** The hook that deferred (for example `sdk.0`), when known. */
  source?: string;
  reason?: string;
  status: DeferredToolStatus;
  decidedAt?: number;
  /** The person's message for the model, with a decision. */
  message?: string;
}

export interface DeferredToolDecision {
  decision: "allow" | "deny";
  message?: string;
}

/** What the tool executor needs from the session's registry. */
export interface DeferredToolPort {
  /** Records a call a hook deferred; undefined when it cannot be recorded (the caller then asks). */
  defer(toolCallId: string, toolName: string, input: unknown, details: { source?: string; reason?: string }): DeferredToolCall | undefined;
  /**
   * Applies, once, a decision a person made for a deferred call that is now repeated: the same tool
   * with exactly the same input. Undefined when none is waiting.
   */
  takeDecision(toolName: string, input: unknown): DeferredToolDecision | undefined;
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canonicalJson(entry)}`).join(",")}}`;
}

export function deferredCallDigest(toolName: string, input: unknown): string {
  return createHash("sha256").update(canonicalJson({ toolName, input })).digest("hex");
}

/** Most calls a session keeps; the oldest finished ones go first. */
export const DEFERRED_TOOL_CALL_LIMIT = 64;

export class DeferredToolRegistry implements DeferredToolPort {
  private calls: DeferredToolCall[] = [];
  private storing: Promise<unknown> = Promise.resolve();

  /** `persist` stores the whole list with the session (a session entry); failures are the caller's. */
  constructor(
    private readonly persist: (calls: readonly DeferredToolCall[]) => Promise<void> | void,
    private readonly now: () => number = Date.now,
  ) {}

  private store(): void {
    this.storing = this.storing.then(() => this.persist(this.list())).catch(() => undefined);
  }

  /** Resolves when every change so far has been stored. */
  flush(): Promise<unknown> {
    return this.storing;
  }

  restore(calls: readonly DeferredToolCall[]): void {
    this.calls = calls.map((call) => ({ ...call }));
  }

  list(): DeferredToolCall[] {
    return this.calls.map((call) => ({ ...call }));
  }

  pending(): DeferredToolCall[] {
    return this.calls.filter((call) => call.status === "pending").map((call) => ({ ...call }));
  }

  defer(toolCallId: string, toolName: string, input: unknown, details: { source?: string; reason?: string }): DeferredToolCall | undefined {
    let copy: unknown;
    try {
      copy = input === undefined ? undefined : JSON.parse(JSON.stringify(input));
    } catch {
      return undefined;
    }
    const call: DeferredToolCall = {
      toolCallId,
      toolName,
      input: copy,
      digest: deferredCallDigest(toolName, copy),
      deferredAt: this.now(),
      ...(details.source ? { source: details.source } : {}),
      ...(details.reason ? { reason: details.reason } : {}),
      status: "pending",
    };
    this.calls = this.calls.filter((existing) => existing.toolCallId !== toolCallId);
    this.calls.push(call);
    while (this.calls.length > DEFERRED_TOOL_CALL_LIMIT) {
      const finished = this.calls.findIndex((existing) => existing.status === "resumed");
      this.calls.splice(finished >= 0 ? finished : 0, 1);
    }
    this.store();
    return { ...call };
  }

  /** A person's decision for a pending call. */
  decide(toolCallId: string, decision: DeferredToolDecision): DeferredToolCall {
    const call = this.calls.find((existing) => existing.toolCallId === toolCallId);
    if (!call) throw new DeferredToolError("not_found", `No deferred tool call ${toolCallId}.`);
    if (call.status !== "pending") throw new DeferredToolError("not_pending", `The deferred tool call ${toolCallId} is already ${call.status}.`);
    call.status = decision.decision === "allow" ? "allowed" : "denied";
    call.decidedAt = this.now();
    if (decision.message) call.message = decision.message.slice(0, 2_000);
    this.store();
    return { ...call };
  }

  takeDecision(toolName: string, input: unknown): DeferredToolDecision | undefined {
    let digest: string;
    try {
      digest = deferredCallDigest(toolName, input === undefined ? undefined : JSON.parse(JSON.stringify(input)));
    } catch {
      return undefined;
    }
    const call = this.calls.find((existing) => (existing.status === "allowed" || existing.status === "denied") && existing.digest === digest);
    if (!call) return undefined;
    const decision: DeferredToolDecision = { decision: call.status === "allowed" ? "allow" : "deny", ...(call.message ? { message: call.message } : {}) };
    call.status = "resumed";
    this.store();
    return decision;
  }

  /**
   * The note the resumed run starts with: every decision a person made since, so the model knows
   * what happened to the calls it saw stop. Empty when nothing was decided.
   */
  decisionsNote(): string | undefined {
    const decided = this.calls.filter((call) => call.status === "allowed" || call.status === "denied");
    if (decided.length === 0) return undefined;
    const lines = [
      "These tool calls were deferred earlier, and a person has now decided each one.",
      "A deferred call did not run when you made it.",
    ];
    for (const call of decided) {
      lines.push(
        call.status === "allowed"
          ? `- ${call.toolName} (call ${call.toolCallId}): ALLOWED. Make exactly the same call again now with the same input; it will run once without being deferred.${call.message ? ` The person said: ${call.message}` : ""}`
          : `- ${call.toolName} (call ${call.toolCallId}): DENIED.${call.message ? ` The person said: ${call.message}` : ""} Do not make this call again; continue without it or choose another way.`,
      );
    }
    return lines.join("\n");
  }
}

export class DeferredToolError extends Error {
  constructor(
    readonly code: "not_found" | "not_pending",
    message: string,
  ) {
    super(message);
    this.name = "DeferredToolError";
  }
}
