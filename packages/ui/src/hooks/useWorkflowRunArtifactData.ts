import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { WORKFLOW_ARTIFACT_LIMITS } from "@orvlet/shared/orvlet-protocol-v4";
import type { ArtifactItem } from "@/app-shell/workflow-artifacts/presets/index.js";
import { logger } from "@/logger.js";
import { useV4Conversation } from "@/v4/V4ConversationContext.js";

/**
 * Preset item count.
 *
 * Invariant: **the count is a projection of the journal**. Reads with `kind = "report"` and `artifact_id` are compatible with
 * the journal; the pure function `applyArtifactItems` then breaks them into cards / table / timeline / items—any surface
 * (small card, full-size tab, cold resume) gets the same map from the same set of lines.
 *
 * ```
 * projected artifacts[id].itemCount increases
 *        │  (a new signal may indicate more than one—see the note in 3a)
 *        ▼
 *  workflowRunArtifactData({ afterSequence: the last received sequence })
 *        │
 *        ▼  hasMore keeps paging until empty
 *   items[] appended  ──▶  applyArtifactItems  ──▶  one or more items
 * ```
 */

/**
 * Paging to empty takes at most a few pages. `REPORT_CAPS` is 256 items / run, page size 200, so normally
 * no more than two pages; this upper bound only prevents an implementation that won't return `hasMore: false` from locking up the rendering thread.
 */
const MAX_PAGES_PER_DRAIN = 16;

/**
 * When `itemCount` rises again during a single pass, it takes several rounds before it settles (`pendingRef`).
 * Each round is an "upload from the local end to the end" read, and under normal circumstances one round comes back empty.
 */
const MAX_FOLLOW_UP_ROUNDS = 8;

interface WorkflowRunArtifactDataState {
  items: readonly ArtifactItem[];
  loading: boolean;
  /** The session does not support item counts (old CLI): the label is not displayed, distinguishing it from "no data yet". */
  unavailable: boolean;
  error: string | null;
}

/** Missing capability `useWorkflowRunArtifacts`: via JSON-RPC it is only reliable after the message. */
function isWorkflowRunArtifactDataCapabilityMissing(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("capabilityUnsupported") || message.includes("ArtifactItems");
}

function emptyState(): WorkflowRunArtifactDataState {
  return { items: [], loading: false, unavailable: false, error: null };
}

export function useWorkflowRunArtifactData(options: {
  sessionId: string;
  runId: string;
  artifactId: string;
  /**
   * The update signal = the projected `itemCount` has increased; it may indicate **more than one item**
   * (see the note in 3a), so it is only used as "there may be more"; it should not be used as the item count — the real count is
   * `items.length`.
   */
  itemCount?: number;
  enabled?: boolean;
}): WorkflowRunArtifactDataState {
  const { workflowRunArtifactData } = useV4Conversation();
  const [state, setState] = useState<WorkflowRunArtifactDataState>(emptyState);
  const requestVersionRef = useRef(0);
  const inFlightRef = useRef(false);
  /** A new update signal arrives at the tail: it must be drained before the end, otherwise the final item will never appear. */
  const pendingRef = useRef(false);
  /**
   * The last received `sequence`—used to detect increases.
   *
   * Intentionally uses a ref instead of reading from the end of `state.items`: `state` is only updated on the next render after `setState`,
   * and the fix happens **within the same async function**; reading state would get the end of the round and add the same
   * sequence twice.
   */
  const cursorRef = useRef<number | undefined>(undefined);
  /**
   * The last accepted `itemCount`; `undefined` = this round has not yet been settled / has no items,
   * the total count is rolled back, and the incremental effect only marks the row and returns—otherwise every item
   * would make a wasted trip and the empty re-request would happen again.
   */
  const lastDrainedCountRef = useRef<number | undefined>(undefined);

  const { artifactId, runId, sessionId } = options;
  const enabled =
    options.enabled !== false && sessionId.length > 0 && runId.length > 0 && artifactId.length > 0;

  /**
   * Paging to empty. `replace` does a full recovery / cuts the run; `append` adds incrementally.
   *
   * The only gate (`inFlightRef`): it is normal for `itemCount` to rise again in one pull (the script reports once per round),
   * returning to the same sequence and adding twice. While blocked, **do not abandon**, but record `pendingRef` to pick it up,
   * and run it before this one ends—otherwise the **last** report of a run will never be painted
   * (there will no longer be an `itemCount` change to trigger the next draw).
   */
  const drain = useCallback(
    async (mode: "replace" | "append") => {
      if (!enabled) return;
      if (inFlightRef.current) {
        pendingRef.current = true;
        return;
      }
      inFlightRef.current = true;
      const requestVersion = ++requestVersionRef.current;
      setState((current) => ({ ...current, loading: true, error: null }));
      try {
        let round = 0;
        let currentMode = mode;
        for (;;) {
          pendingRef.current = false;
          const collected: ArtifactItem[] = [];
          let cursor = currentMode === "append" ? cursorRef.current : undefined;
          for (let page = 0; page < MAX_PAGES_PER_DRAIN; page += 1) {
            const result = await workflowRunArtifactData({
              sessionId,
              runId,
              artifactId,
              ...(cursor === undefined ? {} : { afterSequence: cursor }),
              limit: WORKFLOW_ARTIFACT_LIMITS.defaultItemsPerPage,
            });
            if (requestVersion !== requestVersionRef.current) return;
            collected.push(...result.items);
            const lastSequence = result.items.at(-1)?.sequence;
            if (lastSequence !== undefined) cursor = lastSequence;
            if (!result.hasMore || result.items.length === 0) break;
          }
          if (requestVersion !== requestVersionRef.current) return;
          cursorRef.current = cursor;
          const settledMode = currentMode;
          setState((current) => ({
            items: settledMode === "replace" ? collected : [...current.items, ...collected],
            loading: false,
            unavailable: false,
            error: null,
          }));
          round += 1;
          if (!pendingRef.current || round >= MAX_FOLLOW_UP_ROUNDS) break;
          currentMode = "append";
        }
      } catch (caught) {
        if (requestVersion !== requestVersionRef.current) return;
        if (isWorkflowRunArtifactDataCapabilityMissing(caught)) {
          setState((current) => ({
            items: mode === "replace" ? [] : current.items,
            loading: false,
            unavailable: true,
            error: null,
          }));
          return;
        }
        const message = caught instanceof Error ? caught.message : String(caught);
        logger.warn("[workflow-artifacts] Read the bookmark failure", {
          artifactId,
          error: message,
          runId,
          sessionId,
        });
        setState((current) => ({ ...current, loading: false, error: message }));
      } finally {
        inFlightRef.current = false;
        pendingRef.current = false;
      }
    },
    [artifactId, enabled, runId, sessionId, workflowRunArtifactData],
  );

  // Cut items / cut run / from closed to open: first clear the whole cache; otherwise the old item will remain on this canvas forever.
  useEffect(() => {
    requestVersionRef.current += 1;
    cursorRef.current = undefined;
    lastDrainedCountRef.current = undefined;
    setState(emptyState());
    if (!enabled) return;
    void drain("replace");
  }, [drain, enabled]);

  // Incremental: `itemCount` rises continuously.
  //
  // In the gate **there is no** "local item has not yet been drawn" case: it is declared once at the top of the script, after which each round only reports.
  // Cache the data item; at the moment of suspension it is locally empty, so blocking it with the empty check would mean it never draws the first item.
  // On re-entry, the duplicate trigger is discarded by the single-flight gate (re-entry); the effect ran and took the gate.
  const itemCount = options.itemCount ?? 0;
  useEffect(() => {
    if (!enabled) return;
    // The first run of this round: a full recovery is running, so only the baseline is recorded here. The effect declaration order guarantees that this one runs first.
    if (lastDrainedCountRef.current === undefined) {
      lastDrainedCountRef.current = itemCount;
      return;
    }
    if (itemCount === lastDrainedCountRef.current) return;
    lastDrainedCountRef.current = itemCount;
    void drain("append");
  }, [drain, enabled, itemCount]);

  return useMemo(() => state, [state]);
}
