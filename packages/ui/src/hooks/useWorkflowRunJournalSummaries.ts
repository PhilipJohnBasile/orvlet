import { useEffect, useRef, useState } from "react";
import type { V4ConversationWorkflowRunSummary } from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";

/**
 * Discovery lookup for dwf runs.
 *
 * It is no longer attached to the bottom of the card —
 * after a restart, the projected CLI cold-reads from the journal; the remaining consumers are the run directory page and the task list
 * "workflow is finished N" count: the list shows the most recent 64 projects, but for the last 8 the cold open's first check may still land before the subscription
 * and fail, so the re-check meaning below is preserved.
 *
 * This logic was inherent to `SessionPane`, a one-shot output whose failure is silently `null`.
 * And the discovery query effect declares a lease/subscribe effect; before that, the CLI follows a strict order, and then it is reopened
 * Opening a historical session before its subscription lands, the host record is not yet on the books → `sessionNotFound` → the entire returned piece
 * disappears, and the card stays for the rest of its life stuck in the "compiled but no run" mode (only scripts and static charts open, no detailed page entry).
 * The CLI side has already filled the cold-session gap; here is the second half: what can genuinely be re-tested is re-tested.
 */

/**
 * The absence of capability (old CLI without this query / dwf journal unavailable, run service unstructured) and ordinary failure
 * must be separated: the former is a stable fact, and re-examination would only make one pane fail the RPC repeatedly; the latter (cold session)
 * should be asked again on reconnect.
 *
 * This matches `isWorkflowRunEventsCapabilityMissing`: the JSON-RPC error remains only after the message and is reliable,
 * and both modes are accepted — `reasonCode` determines it if transmitted, otherwise the capability function uses a hardcoded value.
 * Intentionally **not** treating `sessionNotFound` as capability missing: that is exactly what is worth re-examining.
 */
function isWorkflowRunsCapabilityMissing(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("capabilityUnsupported") || message.includes("listDynamicWorkflowRuns");
}

/**
 * A session journal run not found (or absent) yields `null` — a total absence, and the card stays
 * in the "written but no run" form, never assuming an entry exists.
 *
 * `live` is the signal of the host record's presence (subscription ACK); when it goes cold (thaws) false→true, that jump
 * is the only time worth retrying, so here there is no question, no evasion: a `live` failure is a real failure.
 *
 * `refreshKey` is the only thing actively refreshed after receipt (the freshness source for the run listing page and task list counts: the calling page passes in the run count of "currently paid").
 * Provide it, so the session runs one more page read. `revision` is intentionally not accepted — the key is that one
 * event lifts it once, turning one read into a stream.
 */
export function useWorkflowRunJournalSummaries(options: {
  sessionId: string | null;
  live: boolean;
  /**
   * The answer says: this question is only meaningful when asked about a pane; the absence is real.
   *
   * The journal is keyed by the **parent session**, and the insert only reads the transcript.
   * (dwf actor / subagent) `SessionPane`s carry the child session without distinction, sending this query with the session id.
   * This is the minor case; the major case is a CLI cold session prefix matched to a **running** detached session
   * — the second ghost runtime: double-writing the same event log, with the live broadcast frozen at "Worked xx seconds".
   * The CLI side already has hasLiveConversation for this; here it is the UI side: if the pane is not asked, there is no question at all.
   */
  enabled?: boolean;
  /** Without this key, the number is the CLI capability-missing threshold (16 / upper limit 64). */
  limit?: number;
  refreshKey?: number | string;
}): readonly V4ConversationWorkflowRunSummary[] | null {
  const { workflowRuns } = useV4Conversation();
  const { enabled = true, limit, live, refreshKey, sessionId } = options;
  const [summaries, setSummaries] = useState<readonly V4ConversationWorkflowRunSummary[] | null>(
    null,
  );
  /**
   * The **recently** closed session and its answer (`null`).
   *
   * It is the "session + answer", not just a simple "asked": the pane's `effectiveSessionId` will change
   * (draft reversal, fork, …) and remembering only the session id: if you fall back to a session you have already asked, you lose both ends —
   * both early returns are not re-checked, and because the session change is clear and the journal is forever empty,
   * it is cheap; an always-empty entry point is not cheap.
   *
   * `refreshKey` note: its lifting is considered "this answer has expired". **But lack of capability is not affected by it**
   * (see below), so it is not appropriate to use a single label for this comparison.
   */
  const settledRef = useRef<{
    sessionId: string;
    refreshKey: number | string | undefined;
    summaries: readonly V4ConversationWorkflowRunSummary[] | null;
  } | null>(null);
  /**
   * Capability absence is a **per-session** final fact: the old CLI / journal does not run because a run changed.
   * As in the list above, this is for `refreshKey`: it cannot be lifted through that — otherwise, every run
   * would again be destroyed to fail RPC, and that is exactly what the class was first written to avoid.
   */
  const capabilityMissingSessionRef = useRef<string | null>(null);

  useEffect(() => {
    if (!enabled || !sessionId) {
      setSummaries(null);
      return;
    }
    if (capabilityMissingSessionRef.current === sessionId) {
      setSummaries(null);
      return;
    }
    const settled = settledRef.current;
    if (settled?.sessionId === sessionId && settled.refreshKey === refreshKey) {
      // One caveat: `live` must not trigger more than one RPC (for a live run, the journal is only history).
      setSummaries(settled.summaries);
      return;
    }
    // Session switch: joining a previous session's run to this session's card would be a wrong join.
    // (`refreshKey` only increments: empty → new result, and it never shows the old data before the new one lands.)
    setSummaries(null);
    let alive = true;
    workflowRuns({ sessionId, ...(limit === undefined ? {} : { limit }) }).then(
      (result) => {
        if (!alive) return;
        settledRef.current = { sessionId, refreshKey, summaries: result.runs };
        setSummaries(result.runs);
      },
      (error: unknown) => {
        if (!alive) return;
        if (isWorkflowRunsCapabilityMissing(error)) {
          capabilityMissingSessionRef.current = sessionId;
        } else {
          // Cold sessions are the most common case here; `live` fetching will automatically retry, and the logs make the rest easy to inspect.
          logger.warn("[workflow-run] to read run The failure ( journal Returning is short)", {
            error: error instanceof Error ? error.message : String(error),
            live,
            sessionId,
          });
        }
        setSummaries(null);
      },
    );
    return () => {
      alive = false;
    };
  }, [enabled, limit, live, refreshKey, sessionId, workflowRuns]);

  return summaries;
}
