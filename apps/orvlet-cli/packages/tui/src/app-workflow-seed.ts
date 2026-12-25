// Cold start / restore mirrors for session replay, replant, and interrupted notice.
//
// Three disciplines:
//   1. The operation comes **only** from the return: `replayWorkflowRuns` delivers the journal in sequence order, and live
//      Same progress overlay, each piece sharing the reducer — replaying ordinary real events will not let the place return (the prohibition targets
//      "With a summary of the synthesized disorder incident," that prohibition still holds: the summary only adds the display name).
//   2. Supplement only display names: label / updatedAt; not created status, not guessing resumable (that is state, reducer, and transport).
//   3. No second clock: only fired on each app state change, not polling, not setInterval.
import React from "react";
import type { TuiCopy } from "@orvlet/i18n";
import type { WorkflowRunProgressEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import type { Message } from "./app-model.js";
import type { TuiListWorkflowRuns, TuiReplayWorkflowRuns, TuiWorkflowRunSummary } from "./types.js";
import type { TuiWorkflowRunSeed } from "./app-workflow-mirror.js";

/** The summary → is passed only to servers to show the fact; missing reservations stay missing (the "not created" label). */
function workflowRunSeedFromSummary(summary: TuiWorkflowRunSummary): TuiWorkflowRunSeed {
  return {
    runId: summary.runId,
    ...(summary.label === undefined ? {} : { label: summary.label }),
    ...(summary.updatedAt === undefined ? {} : { updatedAt: summary.updatedAt }),
  };
}

/** One-shot notification text. The label returns in the absence of a runId — a list with fewer than one label is degraded, not an error. */
function workflowInterruptedNoticeText(seed: TuiWorkflowRunSeed, copy: TuiCopy): string {
  return copy.transcript.workflow.interruptedNotice({
    label: seed.label ?? seed.runId,
    runId: seed.runId,
  });
}

/**
 * Reference line appended to a resumable run to rewrite. No run output at 0 time (excluded by spec).
 *
 * Use the system Go rather than a fake user; this is not what the user says.
 */
function appendWorkflowInterruptedNotices(
  messages: Message[],
  seeds: readonly TuiWorkflowRunSeed[],
  copy: TuiCopy,
): Message[] {
  if (seeds.length === 0) return messages;
  return [
    ...messages,
    ...seeds.map((seed) => ({
      content: workflowInterruptedNoticeText(seed, copy),
      role: "system" as const,
    })),
  ];
}

/**
 * start / `/resume` then suggested runs: the ones the service marked `resumable`.
 *
 * **It's not sorted**: `updatedAt` is a display-only field. Its port contract explicitly forbids readers from using it to reorder — order is the responsibility of the storage layer
 * (most recently updated first); re-reading the page will move things again according to the server tie-break.
 */
function interruptedWorkflowNotices(
  summaries: readonly TuiWorkflowRunSummary[],
): readonly TuiWorkflowRunSeed[] {
  return summaries.filter((summary) => summary.resumable === true).map(workflowRunSeedFromSummary);
}

/**
 * When charged, hydrate first, then supplement.
 *
 * Order matters: hydration puts the entry in place first, showing the real number of steps; the supplement then only gives the name
 * and the TUI does not block — real-time events keep flowing and re-render the run.
 *
 * Hydration refs are called indirectly; the dependency injects only two query functions into the identity: the entry object is new on every render, and depending on it directly
 * would cause every render to run a query (that is the second clock).
 */
export function useWorkflowRunSeeding(input: {
  copy: TuiCopy;
  listWorkflowRuns?: TuiListWorkflowRuns;
  replayWorkflowRuns?: TuiReplayWorkflowRuns;
  /** Runs already in the mirror (events already received in this process) — remove them. */
  knownRunIds: () => ReadonlySet<string>;
  replay: (envelopes: readonly WorkflowRunProgressEnvelope[]) => void;
  seed: (seeds: readonly TuiWorkflowRunSeed[]) => void;
  setMessages: React.Dispatch<React.SetStateAction<Message[]>>;
}): void {
  const latest = React.useRef(input);
  latest.current = input;
  const { listWorkflowRuns, replayWorkflowRuns } = input;

  React.useEffect(() => {
    if (!listWorkflowRuns && !replayWorkflowRuns) return;
    let cancelled = false;
    void (async () => {
      if (replayWorkflowRuns) {
        try {
          const envelopes = await replayWorkflowRuns({
            excludeRunIds: latest.current.knownRunIds(),
          });
          if (cancelled) return;
          if (envelopes.length > 0) latest.current.replay(envelopes);
        } catch {
          // Failure must not be returned; the TUI must not block.
        }
      }
      if (!listWorkflowRuns) return;
      let summaries: readonly TuiWorkflowRunSummary[];
      try {
        summaries = await listWorkflowRuns();
      } catch {
        return;
      }
      if (cancelled || summaries.length === 0) return;
      latest.current.seed(summaries.map(workflowRunSeedFromSummary));
      // Order is the server's order (not most-recently-updated first) — the port contract forbids reordering on the read side.
      const resumable = interruptedWorkflowNotices(summaries);
      if (resumable.length === 0) return;
      latest.current.setMessages((current) =>
        appendWorkflowInterruptedNotices(current, resumable, latest.current.copy),
      );
    })();
    return () => {
      cancelled = true;
    };
  }, [listWorkflowRuns, replayWorkflowRuns]);
}
