// Interrupted-turn terminal receipt (specs/interrupted-terminal-scrollback-v153-row-1230.md).
//
// Event order (in the agent that owns the session):
//   detection → stored receipt for this anchor? reuse : ask the owning Host once (read-only stdio
//   reverse request) → store one `runtime/interrupted_terminal_snapshot` entry → interruption.terminals
//
// The Host stays the only owner of the terminals; this never starts, stops or writes to one.

import { randomUUID } from "node:crypto";
import { type SessionId, type SessionStorePort } from "@orvlet/contracts";
import {
  orvletInterruptedTerminalSnapshotResponseSchema,
  orvletInterruptedTerminalTabSchema,
  orvletProtocolMethods,
  type OrvletInterruptedTerminalTab,
} from "@orvlet/shared";
import type { TurnInterruptionSnapshotState } from "@orvlet/shared/orvlet-protocol-v4";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

export const SESSION_ENTRY_INTERRUPTED_TERMINAL_SNAPSHOT = "runtime/interrupted_terminal_snapshot";
const REQUEST_TIMEOUT_MS = 5_000;

export interface InterruptedTerminalReceiptEntryData {
  anchorMessageId: string;
  capturedAt: number;
  /** Empty when the Host had no terminal with output (or could not answer): no receipt is shown. */
  tabs: OrvletInterruptedTerminalTab[];
}

function parseEntry(data: unknown): InterruptedTerminalReceiptEntryData | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const record = data as Record<string, unknown>;
  if (typeof record.anchorMessageId !== "string" || !record.anchorMessageId) return undefined;
  if (typeof record.capturedAt !== "number" || !Array.isArray(record.tabs)) return undefined;
  const tabs = record.tabs.flatMap((tab) => {
    const parsed = orvletInterruptedTerminalTabSchema.safeParse(tab);
    return parsed.success ? [parsed.data] : [];
  });
  return { anchorMessageId: record.anchorMessageId, capturedAt: record.capturedAt, tabs: tabs.slice(0, 4) };
}

export async function readInterruptedTerminalReceipt(
  store: Pick<SessionStorePort, "sessionEntries"> | undefined,
  sessionId: string,
): Promise<InterruptedTerminalReceiptEntryData | undefined> {
  if (!store?.sessionEntries) return undefined;
  const entries = await store.sessionEntries({
    sessionID: sessionId as SessionId,
    type: SESSION_ENTRY_INTERRUPTED_TERMINAL_SNAPSHOT,
  });
  return entries.map((entry) => parseEntry(entry.data)).find((entry) => entry !== undefined);
}

async function saveReceipt(
  store: Pick<SessionStorePort, "saveSessionEntry"> | undefined,
  sessionId: string,
  data: InterruptedTerminalReceiptEntryData,
): Promise<void> {
  if (!store?.saveSessionEntry) return;
  const now = Date.now();
  await store.saveSessionEntry({
    // One entry per session: a later interrupted turn replaces it.
    id: `${sessionId}:interrupted_terminal_snapshot`,
    sessionID: sessionId as SessionId,
    type: SESSION_ENTRY_INTERRUPTED_TERMINAL_SNAPSHOT,
    touchSession: false,
    time: { created: now, updated: now },
    data,
  });
}

/** In-flight requests per session and anchor, so concurrent detections ask the Host once. */
const inFlight = new Map<string, Promise<InterruptedTerminalReceiptEntryData | undefined>>();

/**
 * The terminal receipt of this interruption: the stored one for its anchor, else one read-only
 * request to the Host that owns this session's workspace. Never throws; no receipt on any failure.
 */
export async function resolveInterruptedTerminalReceipt(
  context: OrvletProtocolAgentServerContext,
  sessionId: string,
  anchorMessageId: string,
): Promise<TurnInterruptionSnapshotState["terminals"]> {
  const store = context.deps.sessionStore;
  try {
    const stored = await readInterruptedTerminalReceipt(store, sessionId);
    let receipt = stored?.anchorMessageId === anchorMessageId ? stored : undefined;
    if (!receipt) {
      const workspace = context.sessions.get(sessionId)?.workspace;
      // Without the live session binding there is no authenticated workspace to ask about.
      if (!workspace) return undefined;
      const key = `${sessionId}\u0000${anchorMessageId}`;
      let pending = inFlight.get(key);
      if (!pending) {
        pending = (async () => {
          let data: InterruptedTerminalReceiptEntryData = { anchorMessageId, capturedAt: Date.now(), tabs: [] };
          try {
            const response = await context.requestClient(
              orvletProtocolMethods.interactionInterruptedTerminalSnapshot,
              { requestId: `${sessionId}:interrupted-terminals:${randomUUID()}`, sessionId, workspace },
              orvletInterruptedTerminalSnapshotResponseSchema,
              { timeoutMs: REQUEST_TIMEOUT_MS },
            );
            if (response.ok && response.snapshot) {
              data = { anchorMessageId, capturedAt: response.snapshot.capturedAt, tabs: response.snapshot.terminals };
            }
          } catch (error) {
            // An older Host ("method not found"), a closed pipe or a timeout: no receipt, no retry.
            context.logger?.debug?.("Interrupted-turn terminal receipt unavailable", {
              event: "turn_interruption.terminals_unavailable",
              sessionId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
          await saveReceipt(store, sessionId, data);
          return data;
        })().finally(() => inFlight.delete(key));
        inFlight.set(key, pending);
      }
      receipt = await pending;
    }
    if (!receipt || receipt.tabs.length === 0) return undefined;
    return { capturedAt: receipt.capturedAt, tabs: receipt.tabs };
  } catch (error) {
    context.logger?.warn("The terminal receipt of an interrupted turn could not be read", {
      event: "turn_interruption.terminals_failed",
      sessionId,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}
