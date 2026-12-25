// A2UI action IDs and correlated action responses (specs/a2ui-action-correlation.md). Pure: no I/O.
import { z } from "zod";

export const A2UI_ACTION_RESPONSE_VERSION = 1;

/** Stable ID of a rendered action: it names the surface, component and action, so an agent can match it. */
export function a2uiActionId(surfaceId: string, componentId: string, name: string): string {
  return [surfaceId, componentId, name].map((part) => encodeURIComponent(part)).join("/");
}

/** One press of an action; the call ID distinguishes repeated presses of the same action. */
export function a2uiActionCallId(actionId: string, sequence: number): string {
  return `${actionId}#${sequence}`;
}

const idText = z.string().min(1).max(600);

/** What the client returns for a pressed action; `callId` is echoed from the request it answers. */
export const a2uiActionResponseSchema = z
  .object({
    version: z.literal(A2UI_ACTION_RESPONSE_VERSION),
    actionId: idText,
    callId: idText,
    status: z.enum(["ok", "error"]),
    result: z.record(z.string(), z.string().max(500)).optional(),
    error: z.string().max(500).optional(),
  })
  .strict();
export type A2uiActionResponse = z.infer<typeof a2uiActionResponseSchema>;

export function buildA2uiActionResponse(input: {
  actionId: string;
  callId: string;
  result?: Record<string, string>;
  error?: string;
}): A2uiActionResponse {
  return a2uiActionResponseSchema.parse({
    version: A2UI_ACTION_RESPONSE_VERSION,
    actionId: input.actionId,
    callId: input.callId,
    status: input.error === undefined ? "ok" : "error",
    ...(input.result ? { result: input.result } : {}),
    ...(input.error === undefined ? {} : { error: input.error }),
  });
}

export function parseA2uiActionResponse(value: unknown): A2uiActionResponse | null {
  const parsed = a2uiActionResponseSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** Calls the agent has been shown and not yet had answered, keyed by call ID. */
export interface A2uiPendingActions {
  readonly pending: ReadonlyMap<string, string>;
}

export function createA2uiPendingActions(): A2uiPendingActions {
  return { pending: new Map() };
}

export function registerA2uiActionCall(state: A2uiPendingActions, actionId: string, callId: string): A2uiPendingActions {
  return { pending: new Map(state.pending).set(callId, actionId) };
}

export type A2uiCorrelation =
  | { kind: "matched"; response: A2uiActionResponse; state: A2uiPendingActions }
  | { kind: "rejected"; reason: "invalid" | "unknown-call" | "action-mismatch" };

/** Matches a response to its pending call; each call is answered once, and a mismatched action ID is refused. */
export function correlateA2uiActionResponse(state: A2uiPendingActions, value: unknown): A2uiCorrelation {
  const response = parseA2uiActionResponse(value);
  if (!response) return { kind: "rejected", reason: "invalid" };
  const expected = state.pending.get(response.callId);
  if (expected === undefined) return { kind: "rejected", reason: "unknown-call" };
  if (expected !== response.actionId) return { kind: "rejected", reason: "action-mismatch" };
  const next = new Map(state.pending);
  next.delete(response.callId);
  return { kind: "matched", response, state: { pending: next } };
}
