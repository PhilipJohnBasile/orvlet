// ============================================================
// Dynamic Workflow Run **status**: the stage / the child agent / health
// ============================================================
// These were moved out of dynamic-workflow-run.port.ts for the same reason as dwf-journal-introspection.ts: that contract
// has reached oxlint's max-lines limit. The public API stays exactly the same — the main port file re-exports every name here,
// and the `@orvlet/contracts` import path is unchanged.
//
// Three fields hang off `DynamicWorkflowRunDetail` and are read when `getRunDetail` is read;
// See the comments on the types below for the contract and constants.

// A rule across the three groups: **time has only one source**, namely `dwf_event.time_created` (the timestamp of the journal event
// The reader now uses `Date.now()` as the floor, which is wrong—it would make a whole week-old history read as "just now" on a cold read,
// The only reason these three sets of fields exist is to make "How long ago" reliable across all journal time fields.
// **Absence**, not 0, not NaN.

/**
 * The status of a phase.
 *
 * - `ahead`: The script declared it, but control flow has not reached it yet — the **only** state with `rounds: 0`;
 * - `current`: the run is still alive, and this is the last phase it entered
 * - `unfinished`: the run finished, but this phase never completed (the process died before it);
 * - `done`: everything else.
 */
export type DynamicWorkflowRunPhaseState = "done" | "current" | "ahead" | "unfinished";

/** The status of a phase (`phase("…")` and `mark`). */
export interface DynamicWorkflowRunPhaseView {
  /** The author's name, from the same vocabulary as `run-launched.phaseNames` / `phase-entered.name`. */
  name: string;
  state: DynamicWorkflowRunPhaseState;
  /** How many times it has been entered (the same name entered again is +1). `ahead` is always 0; the rest are ≥ 1. */
  rounds: number;
  /** Born in this stage nodes have been completed / Untold number of items. */
  nodesSettled: number;
  nodesRunning: number;
  /**
   * **Last time**The moment of entering and the moment of leaving (the next unknown) `phase-entered` The moment).
   * Take the last time rather than the first time: a phase that is turned back around the three rounds, the reader asks, “How long this round has come into.”
   * The current phase has no time of departure; the two are absent when the incident has no time point.
   */
  enteredAt?: number;
  exitedAt?: number;
}

/**
 * A sub-agent of the current situation.**The order of reading is the order of writing**, The previous case was determined:
 *
 * run not terminal:`parked`(Have its own question stops there waiting for answers)→ `waiting`(current ask The Last Life
 * The cycle event is `node-waiting`: in the waiting place or in the escape)→ `executing`(There is ask I am still running)→ `failed`
 * (The last item has been completed ask failed)→ `idle`.
 *
 * run finished: all three living words are gone — `unfinished` (and also ask signed by running, the process is dying in it
 * below)→ `failed` → `done`.
 */
export type DynamicWorkflowRunSubagentState =
  | "idle"
  | "executing"
  | "waiting"
  | "parked"
  | "done"
  | "failed"
  | "unfinished";

/**
 * once ask The tool called that was recently observed.`target` It is shown to people**The clue**(file path and command prefix),
 * Not to enter itself — this link from the engine to here each section is cut by the same interface, and the full text is never entered.
 */
export interface DynamicWorkflowRunSubagentLastTool {
  name: string;
  target?: string;
  /** Watching the one of it `node-progress` The moment of the storage; the incident has no time when the point is absent. */
  at?: number;
}

/** The child is running at the moment ask (There is ask or `running` The time is present). */
export interface DynamicWorkflowRunSubagentAsk {
  siteId: string;
  ordinal: number;
  /** This is the first time that the agent ask (journal of `actorSeq`); The old man is absent. */
  actorSeq?: number;
  /**
   * The first 240 characters of the instructions, so the UI can answer at a glance, "What was this subagent sent to do?"—the beginning only.
   * "Beginning", not "full text": `instructionsHead` is absent in old journal runs; it is **not the full text**.
   */
  instructionsHead?: string;
  /** This time ask of `node-dispatched` The moment; the event is absent when there is no time. */
  startedAt?: number;
  /**
   * It has been analyzed to the next round, accumulated several tools (with `node-progress` to arrive).
   * no `node-progress` the old journal the previous absence — I don’t know `0` reading
   * "No one tool has changed,” these are two different facts.
   */
  turn?: number;
  toolCalls?: number;
  lastTool?: DynamicWorkflowRunSubagentLastTool;
}

/** current ask What is waiting for (the last one) `node-waiting` of observation). */
export interface DynamicWorkflowRunSubagentWait {
  /** `slot` = in the process level of access to the gate;`backoff` = runner to avoid re-examination; `memory` = waiting for free memory for a model on this Mac. */
  cause: "slot" | "backoff" | "memory";
  reason?: string;
  retryAfterMs?: number;
  /**
   * **Enter this waiting**The last time (the last time) waiting Article 1 After Life Cycle Events
   * `node-waiting`), It’s not the last moment: Escape stairs will be sent several times in a row, and the reader’s question is “How long it’s carried out.”
   * The incident was absent when no time was set.
   */
  since?: number;
}

/** A member of the situation (= a actor The example). */
export interface DynamicWorkflowRunSubagentView {
  siteId: string;
  ordinal: number;
  /** `agent("poet")` valid name; anonymous actor Not present, there is no synthesis of the bottom label (with pendingQuestions). */
  name?: string;
  state: DynamicWorkflowRunSubagentState;
  /** The present (or last) time ask It was born at what stage; it was not read when it returned to its own birth stage. */
  phaseName?: string;
  currentAsk?: DynamicWorkflowRunSubagentAsk;
  wait?: DynamicWorkflowRunSubagentWait;
  /**
   * What is the problem (`pendingQuestions[].qid`).**It is only possible to be present when the residence checked**:
   * `health.pendingQuestionsKnown` For the false reading of that time, I don’t know if anyone is waiting to see that field.
   */
  parkedOn?: string;
  /** It has been settled / The failure of it ask The numbers and these ask of token and the node `stats`). */
  stepsSettled: number;
  stepsFailed: number;
  tokens: number;
  /** The last time was observed at the moment of movement (it is the last progressive class event of the node). */
  lastProgressAt?: number;
}

/**
 * run Level and discovery: how much it was pressed right now, how much it should be, and why, and when.
 *
 * **The whole object is only `effective < cap` The time is present**(with detail `maxConcurrency` The same absence rule:
 * A man running full of his own world run No one can say, and the presence here is equal to “it’s being limited.”
 */
export interface DynamicWorkflowRunConcurrencyHealth {
  /** The actual number of governors currently released = min(Sharing the door, {@link cap}). */
  effective: number;
  /**
   * **This is the run's own** ceiling: the user-set value if set; otherwise the local ceiling.
   *
   * With the ceiling unset: a run with `max_concurrency: 3` on a six-core machine will still display "3/6",
   * it looks constrained, but that constraint comes from the user's own setting—not a failure, it is configured.
   */
  cap: number;
  /** The last one `concurrency-changed` The reason (`rate_limited` / `recovered` …). */
  reason?: string;
  /** The moment of the incident is the stake; there is no time when it comes to the absence. */
  since?: number;
}

/** run The whole is not moving. */
export interface DynamicWorkflowRunHealth {
  /** All of run The last moment of progressive events. */
  lastProgressAt?: number;
  /**
   * The last one `run-stalled` The moment, and after that**no**Any progressive events.
   * "“Thanks” is not progress — the waiting period is the stagnation itself, and counting it into it, you will never see stagnation.
   */
  stalledSince?: number;
  concurrency?: DynamicWorkflowRunConcurrencyHealth;
  /** according to the order**The end continues**Failed ask The number: 3 The next connection and dissemination 3 Next are two different situations. */
  consecutiveFailures: number;
  /** The end of the fate (`node-settled { cached: true }`)The number of calculations. */
  cachedSteps: number;
  /** **Only the end run**: Also marked `running` The nodes of the lines, that is, the processes die below them 0 The absence of time. */
  leftoverRunning?: number;
  /**
   * Read this as **whether it can** answer "Are there any questions waiting for an answer?"
   *
   * Pending questions live only in the memory of the process that owns them (see {@link DynamicWorkflowRunDetail.pendingQuestions}),
   * so reading an in-flight run from another process makes "no questions waiting" indistinguishable from "unknown"—and these two
   * cases have completely different next steps. The real condition is: this session holds this run's registration entry, or the run has already
   * ended; for an ended run that no one watched, the `pendingQuestions` field is entirely absent, and nothing
   * will be notified `parked`.
   */
  pendingQuestionsKnown: boolean;
}
