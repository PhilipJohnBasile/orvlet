// ============================================================
// Dynamic Workflow Run: session-owned run lifecycle accounting (resume / close / shutdown / external termination tracking)
// ============================================================
// Reason for the split: dynamic-workflow-run-service.ts reached the oxlint max-lines limit (400), so run lifecycle accounting was moved out to
// this closed lifecycle is split into this file — accounting (final
// entry, failure entry, permanent registration, accounting notification,
// final entry)
// The entries are extracted and packaged with the service-side closure and external termination check.
// They only borrow the service's registration and journal, with a narrow dependency; the service leaves items 6 and 7 unchanged—that is specific to them.

import type { Logger } from "@orvlet/contracts";
import type { JournalStorePort, RunSettlement } from "@orvlet/dynamic-workflow";
import {
  TERMINAL_RUN_STATUSES,
  type RunRegistryEntry,
} from "./dynamic-workflow-run-observation.js";

/** Number of final-run reservations in the in-memory registry (produced only at settlement; the journal does not return the value). */
const TERMINAL_REGISTRY_LIMIT = 32;

/** Notification after a run is settled; `liveRunCount` reports the number of runs still in flight for the service. */
export interface DynamicWorkflowRunSettledNotice {
  runId: string;
  liveRunCount: number;
}

interface RunServiceLifecycleDeps {
  /** read-only `getRun`: external termination detection depends on the run's state. */
  journal: Pick<JournalStorePort, "getRun">;
  logger?: Logger;
  parentSessionId: string;
  /** see `DynamicWorkflowRunServiceDeps.registerResidencyBlockingWork` on the service (unchanged, item 6). */
  registerResidencyBlockingWork?: (work: Promise<unknown>) => void;
  /** the service's live registry, not a snapshot: evict old terminal entries on settlement, enumerate in-flight entries on close, and set trace markers when recording. */
  runs: Map<string, RunRegistryEntry>;
}

interface RunServiceLifecycle {
  /** Number of currently unfinished runs (registry entries with `terminal === undefined`). */
  countLiveRuns(): number;
  /** Subscribe to settlement notifications (written after accounting; the listener only logs errors). Returns the unsubscribe function. */
  subscribeRunSettled(listener: (notice: DynamicWorkflowRunSettledNotice) => void): () => void;
  /** Settlement accounting (submit / amend / resume share): final entry, failure entry, permanent registration. Never rejects. */
  trackSettlement(
    runId: string,
    entry: RunRegistryEntry,
    launched: Promise<RunSettlement>,
  ): Promise<RunSettlement>;
  /** see {@link createRunServiceLifecycle} of close Explain. and so on. */
  close(): Promise<void>;
  /** After closing launch The link error: throw, not give contracts add a member to the rejection enum. */
  assertOpen(): void;
  /** The end of life ⇒ It is written out, each item is written one warn. */
  noteForeignTerminalRow(runId: string): void;
}

/**
 * Closed by ( service Header No change 7).
 *
 * The engine is Ben App the closure ( actor runtime, Event chain, cancellation controller, settlement
 * promise all are here, app there is no host, but journal still stop
 * running — the next activation is only
 * The orphanage is to be overwhelmed, so it is to be closed**Initiative to stop**: using `"interrupted"` abort Every one in the flight, harness to one
 * becoming `engine.stop("interrupted", Interrupted)`, The engine is written by itself resume of stopped.
 *
 * No time to wait: harness received stop “Syncly settle, and wait forward to settle.” promise"It is amend It is already
 * The discipline used (no time replacement status) promise never reject (see {@link RunServiceLifecycle.trackSettlement}).
 */
export function createRunServiceLifecycle(deps: RunServiceLifecycleDeps): RunServiceLifecycle {
  const { runs } = deps;
  const terminalOrder: string[] = [];
  const settledListeners = new Set<(notice: DynamicWorkflowRunSettledNotice) => void>();
  const countLiveRuns = (): number => {
    let live = 0;
    for (const entry of runs.values()) if (entry.terminal === undefined) live += 1;
    return live;
  };
  // Notification in Accounting**afterward**The hearing system (the host) registry The number that has been read must have been removed run.
  const notifySettled = (runId: string): void => {
    if (settledListeners.size === 0) return;
    const notice: DynamicWorkflowRunSettledNotice = { runId, liveRunCount: countLiveRuns() };
    for (const listener of settledListeners) {
      try {
        listener(notice);
      } catch (error: unknown) {
        deps.logger?.warn?.("Dynamic workflow run settled listener threw", {
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "dynamic_workflow.run.settled_listener_failed",
          module: "bootstrap.app",
          runId,
        });
      }
    }
  };
  const subscribeRunSettled = (
    listener: (notice: DynamicWorkflowRunSettledNotice) => void,
  ): (() => void) => {
    settledListeners.add(listener);
    return () => {
      settledListeners.delete(listener);
    };
  };

  const rememberTerminal = (runId: string): void => {
    terminalOrder.push(runId);
    while (terminalOrder.length > TERMINAL_REGISTRY_LIMIT) {
      const evicted = terminalOrder.shift();
      if (evicted !== undefined && runs.get(evicted)?.terminal !== undefined) runs.delete(evicted);
    }
  };

  /**
   * The Accounting ( submit and resume Sharing: Final entry item, failure to one.
   * harness the outer failure (engine structure failure etc.) errored
   * finals: never coded stopped — journal by R
   * The two words and resume UX It is different ( stopped can be recovered, errored Only can be modified).
   */
  const trackSettlement = (
    runId: string,
    entry: RunRegistryEntry,
    launched: Promise<RunSettlement>,
  ): Promise<RunSettlement> => {
    const settlement = launched.then(
      (result) => {
        entry.terminal = result;
        entry.completedAt = new Date();
        rememberTerminal(runId);
        notifySettled(runId);
        return result;
      },
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        deps.logger?.warn?.("Dynamic workflow run failed before settling", {
          errorMessage: message,
          event: "dynamic_workflow.run.start_failed",
          module: "bootstrap.app",
          runId,
        });
        entry.completedAt = new Date();
        const result: RunSettlement = {
          status: "errored",
          error: error instanceof Error ? (error as never) : (new Error(message) as never),
        };
        entry.terminal = result;
        rememberTerminal(runId);
        notifySettled(runId);
        return result;
      },
    );
    // service Header No change 6: Three entrances ( submit / amend / resume)Share this registration point, and must be launch of
    // The same synchronous recording — later one micro task, one permanent
    // residence re-balance can fall between start and registration **after
    // the settlement**
    // of promise (`settlement` never reject, Accounting is done, counting it finally to release.
    deps.registerResidencyBlockingWork?.(settlement);
    return settlement;
  };

  let closed = false;
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    // idempotent + **synchronous**The position:`closed` It must be true in this synchronous, otherwise a time arriving during the closure period launch
    // It will run into and create a engine that no one has.
    closePromise ??= (async () => {
      closed = true;
      const live = [...deps.runs.values()].filter((entry) => entry.terminal === undefined);
      deps.logger?.info?.("Dynamic workflow run service closing", {
        event: "dynamic_workflow.service.closing",
        liveRunCount: live.length,
        module: "bootstrap.app",
        parentSessionId: deps.parentSessionId,
      });
      for (const entry of live) entry.controller.abort("interrupted");
      await Promise.all(live.map((entry) => entry.settlement));
      deps.logger?.info?.("Dynamic workflow run service closed", {
        event: "dynamic_workflow.service.closed",
        module: "bootstrap.app",
        parentSessionId: deps.parentSessionId,
        stoppedRunCount: live.length,
      });
    })();
    return closePromise;
  };

  /**
   * After closing launch is**Link errors**, Not business rejection: the closed door of the permanent pool has already blocked the command side, can go to
   * Here is an indication that someone has surrounded it. So throw it,
   * not give it contracts rejection adds a member — it will allow each
   * caller
   * It is necessary to deal with a branch that never appears in a normal operation.
   */
  const assertOpen = (): void => {
    if (closed) {
      throw new Error(
        "dynamic workflow run service is closed; a launch after App close is a wiring fault",
      );
    }
  };

  /**
   * The end of life ⇒ It is written out, each item is written one warn.
   *
   * The second desktop example is cold to the same session, and its orphans are recovering the book
   * The process is still running run It is finished. read is finished {@link RunRegistryEntry} The life of the article ignores it
   * (observation of synthesizeRunStatus), but this thing itself must be
   * traced — otherwise, “two instances go on each other” can only be
   * And then guess.
   *
   * One time in each article: the tracker rotates once in a second `getTask`, No sign is the same one per second warn. when the mark is not placed
   * Read more once `getRun`(Indice single-line query), even this time after placement save.
   */
  const noteForeignTerminalRow = (runId: string): void => {
    const entry = deps.runs.get(runId);
    if (entry === undefined || entry.terminal !== undefined || entry.foreignTerminalLogged) return;
    const record = deps.journal.getRun(runId);
    if (record === undefined || !TERMINAL_RUN_STATUSES.has(record.status)) return;
    entry.foreignTerminalLogged = true;
    deps.logger?.warn?.("Dynamic workflow run has a foreign terminal row under a live engine", {
      event: "dynamic_workflow.run.foreign_terminal_row",
      journalStatus: record.status,
      module: "bootstrap.app",
      runId,
      ...(record.stopReason === undefined ? {} : { stopReason: record.stopReason }),
    });
  };

  return {
    countLiveRuns,
    subscribeRunSettled,
    trackSettlement,
    close,
    assertOpen,
    noteForeignTerminalRow,
  };
}
