// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// In-process hooks for the embedding program (ledger rows 1758 and 1828, specs/sdk-host-control.md).
// The functions stay in the program's process. The agent asks for their answer when the event
// happens; the answer is ordinary hook output, so allow, deny, defer, an edited tool input, extra
// context and a replaced tool result follow the runtime's own hook rules, and the hooks the user and
// the project configured keep running under their own trust rules.
import { OrvletAcpError } from "./acp-error.js";

export const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PermissionRequest",
  "PostToolUse",
  "PostToolUseFailure",
  "Stop",
  "SubagentStop",
  "PreCompact",
  "SessionEnd",
  "Notification",
] as const;
export type OrvletHookEvent = (typeof HOOK_EVENTS)[number];

/** What a hook callback receives: the runtime's hook input (tool name and input, tool response, ...). */
export interface OrvletHookInput {
  hookEventName: OrvletHookEvent;
  sessionId: string;
  cwd?: string;
  turnId?: string;
  toolCallId?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResponse?: unknown;
  [key: string]: unknown;
}

/** What a hook callback answers (the runtime's hook output). */
export interface OrvletHookOutput {
  decision?: "approve" | "block";
  reason?: string;
  continue?: boolean;
  stopReason?: string;
  additionalContext?: string;
  systemMessage?: string;
  hookSpecificOutput?: {
    hookEventName: OrvletHookEvent;
    permissionDecision?: "allow" | "ask" | "deny" | "defer";
    permissionDecisionReason?: string;
    updatedInput?: unknown;
    additionalContext?: string;
    updatedToolOutput?: unknown;
  };
}

export interface OrvletHookContext {
  hookId: string;
  sessionId: string;
  /** Aborted when the agent stops waiting (timeout, interrupt, closed session). */
  signal: AbortSignal;
}

export type OrvletHookCallback = (
  input: OrvletHookInput,
  context: OrvletHookContext,
) => OrvletHookOutput | void | Promise<OrvletHookOutput | void>;

export interface OrvletHookRegistration {
  /** A tool name, `Read|Write` or a regular expression; absent matches every call of the event. */
  matcher?: string;
  /** How long the agent waits for the answer (default: the agent's hook timeout). */
  timeoutMs?: number;
  /** A failure of the callback (it threw or timed out) blocks the action instead of letting it go on. */
  failClosed?: boolean;
  callback: OrvletHookCallback;
}

export type OrvletHooks = Partial<Record<OrvletHookEvent, readonly OrvletHookRegistration[]>>;

/** A hook run reported by the agent (user, project, managed and SDK hooks alike). */
export interface OrvletHookRunEvent {
  sessionId: string;
  state: "started" | "progress" | "completed" | "failed" | "blocked";
  hookEvent: OrvletHookEvent | string;
  hookRunId: string;
  /** `sdk.<id>` for a hook of this program. */
  hookSource?: string;
  toolName?: string;
  toolCallId?: string;
  outcome?: string;
  durationMs?: number;
  blockReason?: string;
  errorMessage?: string;
}

/** Ready-made answers. Return one from a callback. */
export const hookAnswer = {
  /** PreToolUse: let the call go on without asking. Other hooks, rules and approvals still apply. */
  allow(reason?: string): OrvletHookOutput {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", ...(reason ? { permissionDecisionReason: reason } : {}) } };
  },
  /** PreToolUse: refuse the call; the model is told the reason. */
  deny(reason: string): OrvletHookOutput {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } };
  },
  /** PreToolUse: make the person approve it. */
  ask(reason?: string): OrvletHookOutput {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", ...(reason ? { permissionDecisionReason: reason } : {}) } };
  },
  /**
   * PreToolUse: stop the run at this call until a person decides (needs `deferToolDecisions` on the
   * session; otherwise it is an `ask`). Resume with `prompt(..., { resumeDeferred: true })`.
   */
  defer(reason?: string): OrvletHookOutput {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "defer", ...(reason ? { permissionDecisionReason: reason } : {}) } };
  },
  /** PreToolUse: run the call with this input instead (checked against the tool's schema again). */
  rewriteInput(updatedInput: Record<string, unknown>, reason?: string): OrvletHookOutput {
    return { hookSpecificOutput: { hookEventName: "PreToolUse", updatedInput, ...(reason ? { permissionDecisionReason: reason } : {}) } };
  },
  /** PostToolUse: the model sees this instead of the tool's result (any tool). */
  replaceToolOutput(output: unknown): OrvletHookOutput {
    return { hookSpecificOutput: { hookEventName: "PostToolUse", updatedToolOutput: output } };
  },
  /** UserPromptSubmit, SessionStart, PostToolUse, Stop: extra context for the model. */
  addContext(event: "UserPromptSubmit" | "SessionStart" | "PostToolUse" | "PostToolUseFailure" | "Stop", text: string): OrvletHookOutput {
    return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
  },
  /** UserPromptSubmit and PreToolUse: refuse and stop. */
  block(reason: string): OrvletHookOutput {
    return { decision: "block", reason };
  },
} as const;

interface RegisteredHook {
  id: string;
  event: OrvletHookEvent;
  registration: OrvletHookRegistration;
}

let hookCounter = 0;

/** Checks the registrations and gives each a unique id; `declarations` is what is sent to the agent. */
export function prepareHooks(hooks: OrvletHooks | undefined): { declarations: Array<Record<string, unknown>>; registered: Map<string, RegisteredHook> } {
  const declarations: Array<Record<string, unknown>> = [];
  const registered = new Map<string, RegisteredHook>();
  for (const [event, list] of Object.entries(hooks ?? {})) {
    if (!(HOOK_EVENTS as readonly string[]).includes(event)) throw new OrvletAcpError(-32602, `"${event}" is not a hook event.`);
    for (const registration of list ?? []) {
      if (typeof registration.callback !== "function") throw new OrvletAcpError(-32602, `A ${event} hook needs a callback function.`);
      if (registration.timeoutMs !== undefined && (!Number.isInteger(registration.timeoutMs) || registration.timeoutMs < 100 || registration.timeoutMs > 600_000))
        throw new OrvletAcpError(-32602, "A hook timeoutMs must be a whole number between 100 and 600000.");
      const id = `h${++hookCounter}`;
      registered.set(id, { id, event: event as OrvletHookEvent, registration });
      declarations.push({
        id,
        event,
        ...(registration.matcher ? { matcher: registration.matcher } : {}),
        ...(registration.timeoutMs ? { timeoutMs: registration.timeoutMs } : {}),
        ...(registration.failClosed ? { failClosed: true } : {}),
      });
    }
  }
  if (declarations.length > 64) throw new OrvletAcpError(-32602, "At most 64 hooks can be registered for a session.");
  return { declarations, registered };
}

/** A tool call a hook deferred; the run waits for a person (row 1828). */
export interface DeferredToolCall {
  toolCallId: string;
  toolName: string;
  input: unknown;
  deferredAt: number;
  status: "pending" | "allowed" | "denied" | "resumed";
  source?: string;
  reason?: string;
  decidedAt?: number;
  message?: string;
}
