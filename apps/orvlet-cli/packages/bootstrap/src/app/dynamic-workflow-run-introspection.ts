// ============================================================
// Dynamic Workflow Run Service: internal reading of runs (ListWorkflowRuns / GetWorkflowRun)
// ============================================================
// dynamic-workflow-run-service.ts hit the oxlint max-lines limit (400), so the `listRuns` /
// `getRunDetail`'s two optional port members and their pendingQuestions were split out into this file; the public facade remains from
// The two members in dynamic-workflow-run-service.ts are only of
// interest in the journal area of the service facade —
// The service still determines overall non-implementation when they are absent (see the `introspection` field comments there).

import type {
  DynamicWorkflowRunDetail,
  DynamicWorkflowRunLifecycleStatus,
  DynamicWorkflowRunListItem,
  DynamicWorkflowRunListQuery,
  DynamicWorkflowRunListResult,
  DynamicWorkflowRunPendingQuestion,
  DynamicWorkflowRunPort,
} from "@orvlet/contracts";
import type { JournalStorePort } from "@orvlet/dynamic-workflow";
import { reduceWorkflowRunsState, type WorkflowRunsState } from "@orvlet/shared/orvlet-protocol-v4";
import type { DynamicWorkflowIntrospectableJournal } from "./dynamic-workflow-run-journal.js";
import { readRunScriptPath, readRunSubagentModel } from "./dynamic-workflow-run-launch-anchor.js";
import {
  artifactsOf,
  journalRunSummary,
  registryRunSummary,
  runConcurrencyField,
  runScriptPathField,
  runSubagentModelField,
  terminalErrorField,
  terminalResultField,
  toLogTailEntry,
  TERMINAL_RUN_STATUSES,
  type RunRegistryEntry,
} from "./dynamic-workflow-run-observation.js";
import { replayRunProgressFromEvents } from "./dynamic-workflow-run-replay.js";
import { buildWorkflowRunRoster } from "./dynamic-workflow-run-roster.js";
import type { WorkflowEscalationRegistry } from "./workflow-escalation-registry.js";

/**
 * `getRunDetail` caps the number of `log()` tails. The tails sample
 * narrative progress, not the full log — the complete event
 * log is paginated via {@link DynamicWorkflowRunPort.listEvents}.
 */
const DEFAULT_LOG_TAIL_LIMIT = 20;

/** Internal read service state: registered and retained tables are **the same instance** references, not copies. */
interface DynamicWorkflowRunIntrospectionContext {
  /** Detected by capacity journal (and `journal` is the same object, only the type is wider). */
  introspection: DynamicWorkflowIntrospectableJournal;
  journal: JournalStorePort;
  parentSessionId: string;
  /** service memory registration (in flight) + there is a terminal). */
  runs: ReadonlyMap<string, RunRegistryEntry>;
  /** Upgrade of the Question Standing Table; pendingQuestions is the only source of filtering. */
  escalations: WorkflowEscalationRegistry;
  /**
   * This is the ceiling logic (service is a detail that determines the upper bound for one run;
   * the value itself is not worth mentioning) ({@link runConcurrencyField}). It is a function rather than a number: internal members make a good choice when the service is built, while the ceiling
   * is read on every access.
   */
  concurrencyCeiling: () => number;
}

/** Created `listRuns` / `getRunDetail` two members from the port object returned by service. */
export function createRunIntrospectionMethods(
  ctx: DynamicWorkflowRunIntrospectionContext,
): Required<Pick<DynamicWorkflowRunPort, "listRuns" | "getRunDetail">> {
  const { introspection, journal, parentSessionId, runs, escalations, concurrencyCeiling } = ctx;
  return {
    /**
     * According to the project run: journal to ∪ this session registration
     * form. **read-only** — `possiblyInterrupted` is
     * not read and the journal is not written again (the sibling is an in-flight run body = let it live until the run dies;
     * orphan rights belong only to the owning session; the construction time is the same as file header 4).
     */
    async listRuns(query: DynamicWorkflowRunListQuery): Promise<DynamicWorkflowRunListResult> {
      const limit = Math.max(0, query.limit);
      // Take more one**Only for judgment truncated**, It does not enter the result page. judgment is not possible `length === limit`:
      // The number is exactly the same limit When that will be misinformation, and misinformation will allow the model to track a page of history that does not exist
      // v4 The Web page of the event ( hasMore)It has been used once.
      const rows = introspection.listRuns({
        cwd: query.cwd,
        limit: limit + 1,
        ...(query.statuses === undefined ? {} : { statuses: query.statuses }),
      });
      const journalItems = rows.map((row) => ({
        ...journalRunSummary(row, runs.get(row.runId), parentSessionId),
        spentTokens: row.spentTokens,
      }));

      // Additional registration: submit The engine is not yet, the engine is not createRun In those small tasks, journal by R
      // No trace. missing this, the model just started run It will disappear all in its project list.
      const listed = new Set(rows.map((row) => row.runId));
      const gapItems: DynamicWorkflowRunListItem[] = [];
      for (const [runId, entry] of runs) {
        if (listed.has(runId) || entry.cwd !== query.cwd) continue;
        // It is already existing but not selected by this survey, indicating
        // it is being limit / statuses excluded — additional no
        // Get it back (it is equivalent to making a clearly transmitted filter silently fail).
        if (journal.getRun(runId) !== undefined) continue;
        const summary = registryRunSummary(runId, entry);
        if (query.statuses !== undefined && !query.statuses.includes(summary.status)) continue;
        // The line is not down, but modified run The starting point is submit The moment is clear (see RunRegistryEntry.inheritedTokens).
        // all new run No starting point ⇒ 0, Compatible with the previous.
        gapItems.push({ ...summary, spentTokens: entry.inheritedTokens ?? 0 });
      }

      // in the gap run It is the latest submitted ( journal Only a few micro tasks before the line falls), so press
      // Submission time is ordered time_updated desc of journal before it; limit The whole page.
      gapItems.sort((left, right) => right.createdAt - left.createdAt);
      const merged = [...gapItems, ...journalItems];
      const truncated = merged.length > limit;
      return {
        runs: truncated ? merged.slice(0, limit) : merged,
        // Really present in time:`false` It is the noise field that each page has to carry.
        ...(truncated ? { truncated: true } : {}),
      };
    },

    /** The Single run The details: dwf_run to + Number of nodes + actors + log The Hole + The end-of-the-art product of memory. */
    async getRunDetail(runId: string): Promise<DynamicWorkflowRunDetail | undefined> {
      const row = introspection.getRunRow(runId);
      const entry = runs.get(runId);
      if (row === undefined) {
        // No of both → Unknown (in the tool level) run_not_found). Only the registration → It is
        // The gap above: run It is true, the newspaper not_found It will be a lie.
        if (entry === undefined) return undefined;
        const gapSummary = registryRunSummary(runId, entry);
        // The shape of the circumstances: one event, a nod line is not yet, so the stage table is absent, the list of flowers is empty,
        // Health is null. The only thing that contains is
        // `pendingQuestionsKnown` — the entry is in the hands of this session
        // The stop tab was clearly found (and this moment is right)**Most likely**Stop the question, see below pendingQuestions The note).
        const gapRoster = buildWorkflowRunRoster({
          run: undefined,
          events: [],
          nodes: [],
          actors: [],
          status: gapSummary.status,
          pendingQuestions: escalations.pendingFor(runId),
          now: Date.now(),
        });
        return {
          ...gapSummary,
          // A copy of the gap above the world (see RunRegistryEntry.maxConcurrency): It has not fallen yet, but it is worth it
          // submit At that moment it was clear that the details had no reason to appear unknown in these micro tasks.
          ...runConcurrencyField(entry.maxConcurrency, concurrencyCeiling()),
          // Copy of the gap of the sub-agent model, the same argument (see RunRegistryEntry.subagentModel).
          ...runSubagentModelField(entry.subagentModel),
          // A copy of the scripture file, the same argument (see RunRegistryEntry.scriptPath).
          ...runScriptPathField(entry.scriptPath),
          // There is no authority at the moment, honestly 0; The starting point of use is known (modified) run Heritage of the advance
          // The value, see RunRegistryEntry.inheritedTokens), The newspaper 0 He said, “This lineage No cost.”
          usage: {
            spentTokens: entry.inheritedTokens ?? 0,
            nodesObserved: 0,
            nodesRunning: 0,
            nodesCompleted: 0,
            nodesFailed: 0,
          },
          actors: [],
          logTail: [],
          ...gapRoster,
          ...terminalResultField(gapSummary.status, entry),
          ...terminalErrorField(gapSummary.status, entry),
          // This gap branch is for "run in flight, journal behind": the moment it will not land. **Most likely**
          // The moment of stop — lost it, just started run the one that was
          // blocked actor not visible on the model side.
          ...pendingQuestionsField(escalations, runId),
          // Products: In this section dwf_run not falling yet,
          // but **the nodes may have fallen** — the engine is createRun after
          // that you can immediately putNode one one artifact
          // Well, so here take one time, rather than want to naturally leave: one that has just declared the end of the board is checked in detail run
          // It should not appear that nothing is produced on the model side artifactsOf All the field is absent.
          ...artifactsOf(runId, journal),
        };
      }

      const summary = journalRunSummary(row, entry, parentSessionId);
      const counts = introspection.countNodesByStatus(runId);
      // event**read-only**: The same sequence
      // First, it is cold to put the coating chain back run The panel is in the same state, again connected with the nod line / actor Take care of the situation.
      // Both sides read once is paying twice for the same data, and this query is long run This is the most expensive section.
      const stored = journal.listEvents(runId, {});
      const pendingQuestions = pendingQuestionsOf(escalations, runId, summary.status, entry);
      return {
        ...summary,
        // The upper floor (`dwf_run.caps_max_concurrency`), Only at the bottom of the roof. intentionally not to enter
        // journalRunSummary — it is the common shape of the list lines, a
        // few set fields should not expand each line.
        ...runConcurrencyField(row.caps.maxConcurrency, concurrencyCeiling()),
        // this run the sub-agent model, only in the establishment of the old
        // time. It is not present dwf_run on the list (do not deliberately
        // move) —
        // Authority is `run-launched` The same rule: there is an article to read the article (three articles to build the article are all worthwhile),
        // Only the Cold Range is going to clean the head of the incident. with the co-operation upward world in the same way intentionally does not enter journalRunSummary: A very rare setting
        // The fields should not extend each line of the list.
        ...runSubagentModelField(
          entry === undefined ? readRunSubagentModel(journal, runId) : entry.subagentModel,
        ),
        // this run The script file is present only at the time of recording. with the sub-agent model line by line: authority is `run-launched`
        // The event ( dwf_run There is no this column), there is an article reading the article, only a cold line is going to clean the head of the event; the same intentionally
        // Not to enter journalRunSummary — the list should not be a single
        // AmendWorkflow extended the field.
        ...runScriptPathField(
          entry === undefined ? readRunScriptPath(journal, runId) : entry.scriptPath,
        ),
        usage: {
          // read straight dwf_run.spent_tokens: run grade token The only authority of use.
          spentTokens: row.spentTokens,
          // and the number of wheels that have fallen,**not**"Total number of steps: Dynamic workflow without a static total number,
          // while queued It exists only in the event location, not falling.
          nodesObserved: counts.running + counts.completed + counts.failed,
          nodesRunning: counts.running,
          nodesCompleted: counts.completed,
          nodesFailed: counts.failed,
        },
        actors: journal.listActors(runId).map((actor) => ({
          siteId: actor.siteId,
          ordinal: actor.ordinal,
          // persona Untold: The whole part system prompt It is a natural field without boundaries on the port.
          ...(actor.name === undefined ? {} : { name: actor.name }),
        })),
        logTail: introspection
          .listRecentLogEvents(runId, DEFAULT_LOG_TAIL_LIMIT)
          .map(toLogTailEntry),
        ...buildWorkflowRunRoster({
          run: reduceRunState(row, stored, concurrencyCeiling()),
          events: stored,
          nodes: journal.listNodes(runId),
          actors: journal.listActors(runId),
          status: summary.status,
          ...(pendingQuestions === undefined ? {} : { pendingQuestions }),
          now: Date.now(),
        }),
        ...terminalResultField(summary.status, entry, row),
        ...terminalErrorField(summary.status, entry, row),
        ...(pendingQuestions === undefined || pendingQuestions.length === 0
          ? {}
          : { pendingQuestions }),
        // Product cover: any condition is attached, including failed / cancelled
        // — one is dead 12 the step run it still delivered the map that it
        // produced before `listArtifacts` and the end
        // Take a picture**The same** artifactsOf, Three places give the same list (three places each combined one, later will be
        // "Failure calculation is not one edition” this place is divided). when the parts are absent the whole field.
        ...artifactsOf(runId, journal),
      };
    },
  };
}

/**
 * `getRunDetail` vs. `getTask` on `pendingQuestions` — the distinction.
 *
 * `getTask` reads from the same projection source (the in-memory upgrade snapshot), deliberately not re-reading the journal: the journal only has
 * `raised` / `resolved` events, but "who currently owes an answer" is a live fact inside the process — the unreliable
 * `raised`-only record survives past the death of the process, and the deferred process is already gone.)
 *
 * The entire field is absent (no empty array, for snapshot consistency): an empty array reads as "waited for, answered", absence is read as
 * "no one is waiting."
 */
function pendingQuestionsField(
  escalations: WorkflowEscalationRegistry,
  runId: string,
): Pick<DynamicWorkflowRunDetail, "pendingQuestions"> {
  const pendingQuestions = escalations.pendingFor(runId);
  return pendingQuestions.length === 0 ? {} : { pendingQuestions };
}

/**
 * Read this time**whether it can**Answer “Is there a question waiting for the answer?” and the answer itself
 * (`health.pendingQuestionsKnown`).
 *
 * `undefined` = Not to be found, not to be “no.”**Memory of this process**In the table (see {@link pendingQuestionsField}
 * The argument), so only in two cases this reading is true: run It’s in Ben session’s registration form, or run has ended
 * — the final run according to the definition, no one is still listening.
 * The rest of the situation (brother meeting is flying run, the remains
 * of the death process
 * The empty table looks the same as the “no knowing”, and both of them are two different steps to the model: one can continue to wait,
 * The other one needs to change the way to ask.
 */
function pendingQuestionsOf(
  escalations: WorkflowEscalationRegistry,
  runId: string,
  status: DynamicWorkflowRunLifecycleStatus,
  entry: RunRegistryEntry | undefined,
): readonly DynamicWorkflowRunPendingQuestion[] | undefined {
  const known = entry !== undefined || TERMINAL_RUN_STATUSES.has(status);
  return known ? escalations.pendingFor(runId) : undefined;
}

/**
 * journal event → run panel uses the same source: the task summary of `node-queued` and the progress read of `node-progress`
 * live only in the event, and the rules that pull them out already exist in the reducer, written once — they are reused here, not re-read
 * by writing another parser (the two would sooner or later fork on something like "replaying or clearing the turn").
 *
 * The event is read by the caller; `replayRunProgressFromEvents` is that very chain replayed cold, so here
 * the state and the replay UI see exactly the same bytes.
 */
function reduceRunState(
  row: Parameters<typeof replayRunProgressFromEvents>[0],
  stored: Parameters<typeof replayRunProgressFromEvents>[1],
  concurrencyCeiling: number,
): WorkflowRunsState["runs"][number] | undefined {
  let state: WorkflowRunsState | undefined;
  for (const payload of replayRunProgressFromEvents(row, stored, concurrencyCeiling)) {
    state = reduceWorkflowRunsState(state, payload) ?? state;
  }
  return state?.runs.find((run) => run.runId === row.runId);
}
