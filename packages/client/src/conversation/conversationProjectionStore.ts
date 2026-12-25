/* eslint-disable max-lines -- projection/base/recovery/optimistic must be one atom sharing the store state machine; splitting them reintroduces cross-object contention. */
// Per-session projection store (read-only projection store).
// The only writer is subscription promotion; the UI is read-only. The client follows three rules:
//   1. snapshot → whole replacement, never merge;
//   2. delta applies only within the range ( frame.fromSeq === snapshot.seq), no compensation;
//   3. base lives and dies with the state — the state at disconnect time is not polluted; resubscribing with the current watermark is decided by the server resume/snapshot.
// Except for the optimistic overlay (pending orders excluded), this store produces no conversation facts.
import {
  applyConversationDeltas,
  isDeterministicContentFault,
  parseConversationTopic,
  PROTOCOL_V4_LIMITS,
  SUBSCRIPTION_CONTENT_REJECTED,
  type ConversationDelta,
  type ConversationRow,
  type ConversationSnapshot,
  type ConversationOpenTiming,
  type ConversationTopicFrame,
  type SessionModelTransition,
  type ToolCallRow,
  type TopicFrameDeliveryKind,
} from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "./logger.js";
import type { ConversationTurnNavigatorHydrationResult } from "./conversationTurnNavigatorHelpers.js";
import type { ConversationTransport } from "./transport.js";


/**
 * Subscribe backoff rhythm on runtime change/interruption.
 *
 * When the CUA Helper cold start finishes recycleUntilStable → disposeWorkspace and recycles the agent
 * runtime, a subscribe along the way gets rejectAll; if this transient failure pins status="error",
 * nothing restarts the agent on dispose and no onRuntimeRestart may arrive to lift it, so the panel relies only on the user's
 * "reconnect" button. subscribeConversationV4 goes start-if-needed, so the restart itself will lift the runtime,
 * so here we follow the pattern established for sessionsIndexStore, with a bounded escape.
 */
const RUNTIME_RECYCLE_RETRY_DELAYS_MS = [250, 1_000, 3_000] as const;

/**
 * After the ACK is accepted, wait for authority to enter the projection.
 *
 * The core admission ACK does not wait for TurnStarted/QueueItem/userInput; under normal conditions
 * the path is just one renderer/network round-trip. A 2s window covers the normal desktop/mobile
 * worst-case delay. As the CLI keeps working, the subscribe goes completely quiet and the half-open channel heals itself; on timeout only restore the subscription, not re-send the command.
 */
const ACCEPTED_INPUT_PROJECTION_GRACE_MS = 2_000;
const ACCEPTED_INPUT_COMMAND_TYPES = new Set(["sendText", "sendDesignImplementation"]);

/** To avoid exposing lastError to the user at the end of the timeout (no underlying error object can be referenced by the mutation path). */
const RUNTIME_RECYCLED_ERROR = "Orvlet agent runtime Recycled, recycled failed";

function monotonicNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function roundedDuration(startedAt: number, endedAt: number): number {
  return Math.max(0, Math.round(endedAt - startedAt));
}

/**
 * Handles runtime generation changes/recycling at subscription time and on failure.
 *
 * All three cases stem from the same cause: when the transport closes, OrvletProtocolClient.rejectAll rejects the request
 * (transport closed); when the client is disposed, assertNotDisposed returns early (client disposed);
 * and when the runtime is not yet started, it fails fast (runtime is not running).
 */
function isRuntimeRecycleError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    // A cold subscription may itself bring up the runtime; if a restart encounters an ACK failure, there is no restore and no stop error.
    message.includes("fault.subscription.runtimeRestarted") ||
    message.includes("Orvlet agent transport closed") ||
    message.includes("Orvlet Protocol client disposed") ||
    message.includes("Orvlet Protocol client is disposed") ||
    message.includes("Orvlet Agent runtime is not running")
  );
}

const realUserSourceCommandIdsCache = new WeakMap<
  readonly ConversationRow[],
  ReadonlySet<string>
>();

function getRealUserSourceCommandIds(window: readonly ConversationRow[]): ReadonlySet<string> {
  const cached = realUserSourceCommandIdsCache.get(window);
  if (cached) return cached;
  const ids = new Set<string>();
  for (const row of window) {
    if (row.kind === "userInput" && row.origin === "realUser" && row.sourceCommandId) {
      ids.add(row.sourceCommandId);
    }
  }
  realUserSourceCommandIdsCache.set(window, ids);
  return ids;
}

function hasAcceptedInputProjection(
  snapshot: ConversationSnapshot | null,
  commandId: string,
): boolean {
  if (!snapshot) return false;
  if (snapshot.queue.items.some((item) => item.sourceCommandId === commandId)) return true;
  return getRealUserSourceCommandIds(snapshot.rows.window).has(commandId);
}

export type ConversationStoreStatus =
  // The first subscription (or the first) or the second subscription (or the second).
  | "connecting"
  // subscribed, with contiguous frames.
  | "live"
  // Subscription failed and is waiting for retry().
  | "error"
  // has been released ( SessionDataLayer After withdrawal), no longer accept any operation.
  | "closed";

/** optimistic overlay Item: the command has been uploaded, the server has not yet been confirmed in the projection. */
export interface OptimisticCommand {
  commandId: string;
  type: string;
  issuedAt: number;
}

export interface ConversationStoreState {
  status: ConversationStoreStatus;
  snapshot: ConversationSnapshot | null;
  subscriptionId: string | null;
  lastError: string | null;
  /** first conversation subscribe The low frequency Host/CLI timing; Not entering snapshot The fact. */
  openTiming?: ConversationOpenTiming;
  /** Renderer The first timing; and snapshot Communicate and avoid UI Read to the semi-actualized diagnosis status. */
  rendererTiming?: SessionOpenRendererTiming;
  optimisticCommands: readonly OptimisticCommand[];
  /** loadOlder It is automatic pre-introduction (automatic pre-prevention of reintroduction). */
  loadingOlder: boolean;
  /** CLI Complete Effective projection Return to the Final Planning Catalog. */
  sessionPlans: readonly ToolCallRow[];
  /** Only for trigger plan directory read-only query, Not belonging conversation The agreement facts. */
  planDirectoryRevision: number;
  plansLoading: boolean;
  /**
   * The navigation directory ( turn navigator)The failure generation.
   * not-enough-queries The end of the past only logEpoch It is effective, but
   * "Is there already ≥2 can navigate query"The condition of the growth of the variation, logEpoch Not to mention the journal
   * The content is stable. real-user query Added to ( row.appended/row.upserted in fate realUser userInput,
   * or row.removed Cut the branch) and snapshot This is increased during the total replacement revision, The final cache is ineffective.
   */
  turnNavigatorDirectoryRevision: number;
}

export interface SessionOpenRendererTiming {
  rendererPrepareMs?: number;
  initialFrameTransportMs?: number;
  rendererSnapshotApplyMs?: number;
  snapshotAppliedAt?: number;
}

const INITIAL_STATE: ConversationStoreState = {
  status: "connecting",
  snapshot: null,
  subscriptionId: null,
  lastError: null,
  rendererTiming: undefined,
  optimisticCommands: [],
  loadingOlder: false,
  sessionPlans: [],
  planDirectoryRevision: 0,
  plansLoading: false,
  turnNavigatorDirectoryRevision: 0,
};

const TERMINAL_PLAN_STATUSES: ReadonlySet<ToolCallRow["status"]> = new Set([
  "success",
  "error",
  "cancelled",
]);

function shouldInvalidatePlanDirectory(frame: ConversationTopicFrame): boolean {
  if (frame.payload.kind === "snapshot") return true;
  return frame.payload.deltas.some((delta) => {
    if (delta.op === "row.removed") return true;
    if (delta.op !== "row.appended" && delta.op !== "row.upserted") return false;
    const row = delta.row;
    return (
      row.kind === "toolCall" &&
      row.toolName === "ExitPlanMode" &&
      TERMINAL_PLAN_STATUSES.has(row.status)
    );
  });
}

/**
 * The question is whether the navigation directory needs to fail.
 * not-enough-queries The end was only logEpoch The same result, the same result epoch
 * Added to real-user query After permanent life cache. judgment conditions:
 * - snapshot Total replacement → true (a new state, the final state is abolished);
 * - row.removed → true (rewind/Cutting shift can be navigated query the collection);
 * - row.appended/row.upserted in fate realUser userInput → true (Added/Changes in user issues;
 * - The rest delta (assistant text, tool, reasoning of flow)→ false, It does not trigger heavy detection.
 */
function shouldInvalidateTurnNavigatorDirectory(frame: ConversationTopicFrame): boolean {
  if (frame.payload.kind === "snapshot") return true;
  return frame.payload.deltas.some((delta) => {
    if (delta.op === "row.removed") return true;
    if (delta.op !== "row.appended" && delta.op !== "row.upserted") return false;
    const row = delta.row;
    return row.kind === "userInput" && row.origin === "realUser";
  });
}

function logSubagentProjectionTransition(
  topic: string,
  previous: ConversationSnapshot | null,
  next: ConversationSnapshot,
  delivery: "snapshot" | "deltas",
): void {
  const previousIds = previous?.subagents?.running.map((item) => item.childSessionId) ?? [];
  const nextIds = next.subagents?.running.map((item) => item.childSessionId) ?? [];
  if (
    previousIds.length === nextIds.length &&
    previousIds.every((childSessionId, index) => childSessionId === nextIds[index])
  ) {
    return;
  }
  // interaction bug The root is located in the subscription instant delivery, not React DOM; Only in Agent When operating changes
  // Recording light identity and water level, allowing local recovery to distinguish legal terminals and late-to-fast coverage.
  logger.info("[v4-store] running subagent projection changed", {
    delivery,
    nextBackgroundWorkIds: next.backgroundWorks
      .filter((work) => work.kind === "subagent" && work.status === "running")
      .map((work) => work.childSessionId ?? work.workId),
    nextIds,
    nextSeq: next.seq,
    previousIds,
    previousSeq: previous?.seq ?? null,
    topic,
  });
}

/**
 * More early history ⇔ The first line of the window is not the full line of the first line ( firstRowId and judgment).
 * The pure function store/Components Shared; Immediate Lack/The empty window/Unknown firstRowId All of false.
 */
export function hasOlderRows(snapshot: ConversationSnapshot | null): boolean {
  if (!snapshot) return false;
  const first = snapshot.rows.window[0];
  if (!first || snapshot.rows.firstRowId === null) return false;
  return first.rowId > snapshot.rows.firstRowId;
}

/**
 * A cold window from one turn The middle is cut. turnHeader is complete turn The authority is the point of beginning; the first authority is permitted to
 * lightBoundary, Therefore, it is not possible to judge the first kind, First must be checked turn Is there already a window? header.
 */
export function shouldAutoLoadIncompleteLeadingTurn(
  snapshot: ConversationSnapshot | null,
  loadingOlder: boolean,
): boolean {
  if (loadingOlder || !hasOlderRows(snapshot) || !snapshot) return false;
  const leadingTurnId = snapshot.rows.window[0]?.turnId;
  if (!leadingTurnId) return false;
  return !snapshot.rows.window.some(
    (row) => row.turnId === leadingTurnId && row.kind === "turnHeader",
  );
}

/**
 * rows/range Results are integrated into the local window (combination specifications): rowId Key control, only receiving
 * The first line of the window, the first line, the next line, the second line, the first one, the second one, the next one = rowId Upgrade of the order (full order guaranteed).
 * return null It is unlikely to join (window has not changed, callers have not changed reference).
 */
function mergeOlderRows(
  window: readonly ConversationRow[],
  fetched: readonly ConversationRow[],
): ConversationRow[] | null {
  const firstRowId = window[0]?.rowId ?? Number.POSITIVE_INFINITY;
  const older = fetched.filter((row) => row.rowId < firstRowId);
  if (older.length === 0) return null;
  return [...older, ...window];
}

/**
 * Derived partition of `rows.window` into frozen history + active tail
 * (`specs/streaming-window-step.md`, row 3315).
 *
 * `history` and `tail` have disjoint turn IDs and concatenate element-for-element to `rows`.
 * The store advances the partition on every delta frame (`applyFrame`), so tail-only streaming
 * frames hand the next `rows.window` the exact previous `history` array without visiting history rows.
 */
export interface ConversationRowsPartition {
  /** Rows strictly before the active tail; keeps referential identity while only the tail mutates. */
  readonly history: readonly ConversationRow[];
  /** Suffix containing every row of the last turn (and any interleaved turns whose rows follow its start). */
  readonly tail: readonly ConversationRow[];
}

/**
 * Counters of how many rows partition work visited. Pure in-memory numbers for tests and local
 * diagnostics; never logged or sent anywhere.
 */
export interface ConversationRowsPartitionStats {
  /** Full splits (each visits every row). */
  fullSplits: number;
  /** Rows visited by full splits and by the reference-comparison fallback. */
  historyRowsVisited: number;
  /** Frames whose partition was carried forward by `advanceConversationRowsPartition`. */
  advanced: number;
  /** Frames whose partition was reused by the reference-comparison fallback. */
  comparedReuse: number;
}

const EMPTY_ROWS_PARTITION: ConversationRowsPartition = { history: [], tail: [] };
const rowsPartitions = new WeakMap<readonly ConversationRow[], ConversationRowsPartition>();
const rowsPartitionStats: ConversationRowsPartitionStats = {
  fullSplits: 0,
  historyRowsVisited: 0,
  advanced: 0,
  comparedReuse: 0,
};

export function readConversationRowsPartitionStats(): ConversationRowsPartitionStats {
  return { ...rowsPartitionStats };
}

export function resetConversationRowsPartitionStats(): void {
  rowsPartitionStats.fullSplits = 0;
  rowsPartitionStats.historyRowsVisited = 0;
  rowsPartitionStats.advanced = 0;
  rowsPartitionStats.comparedReuse = 0;
}

/**
 * Returns the cached `{ history, tail }` partition for a `rows.window` array identity.
 * Because the cache is keyed weakly by array reference, consumers always observe the exact
 * partition corresponding to the current `rows` snapshot without holding a second state owner.
 */
export function getConversationRowsPartition(
  rows: readonly ConversationRow[],
): ConversationRowsPartition {
  let partition = rowsPartitions.get(rows);
  if (!partition) {
    partition = splitConversationRows(rows);
    rowsPartitions.set(rows, partition);
  }
  return partition;
}

/**
 * Checks whether a partition is already registered for `rows` (for example after
 * `advanceConversationRowsPartition`). Pure read; does not allocate or populate the cache.
 */
export function hasCachedConversationRowsPartition(rows: readonly ConversationRow[]): boolean {
  return rowsPartitions.has(rows);
}

/**
 * Shared WeakMap-backed memoizer for pure derivations over immutable protocol row arrays.
 * Because `history` keeps its array reference across tail-only streaming frames, history work runs
 * only when history actually changes, and WeakMap entries never extend row-array lifetimes.
 */
export function memoizeByRows<T>(
  fn: (rows: readonly ConversationRow[]) => T,
): (rows: readonly ConversationRow[]) => T {
  const results = new WeakMap<readonly ConversationRow[], T>();
  return (rows) => {
    if (!results.has(rows)) results.set(rows, fn(rows));
    return results.get(rows) as T;
  };
}

/**
 * Advances the cached partition after applying a delta frame in O(deltas × tail).
 * When every delta affects only the existing tail turn(s), `nextRows` inherits the exact
 * `previous.history` array reference. Any structural change (new turn, historical edit, rewind
 * before tail start) leaves `nextRows` unregistered so the next read rebuilds from scratch.
 * Does nothing when nobody has read a partition for `previousRows`.
 */
export function advanceConversationRowsPartition(
  previousRows: readonly ConversationRow[],
  nextRows: readonly ConversationRow[],
  deltas: readonly ConversationDelta[],
): void {
  if (nextRows === previousRows || rowsPartitions.has(nextRows)) return;
  const previous = rowsPartitions.get(previousRows);
  const tailStartRowId = previous?.tail[0]?.rowId;
  if (!previous || tailStartRowId === undefined) return;
  const historyLength = previous.history.length;
  const isTailTurn = (turnId: string) => previous.tail.some((row) => row.turnId === turnId);
  const isTailRow = (rowId: number) => previous.tail.some((row) => row.rowId === rowId);
  for (const delta of deltas) {
    switch (delta.op) {
      case "row.appended":
        if (delta.row.rowId < tailStartRowId || !isTailTurn(delta.row.turnId)) return;
        break;
      case "row.upserted":
        if (!isTailRow(delta.row.rowId) || !isTailTurn(delta.row.turnId)) return;
        break;
      case "row.delta":
        if (!isTailRow(delta.rowId)) return;
        break;
      case "row.removed":
        if (delta.fromRowId <= tailStartRowId) return;
        break;
      default:
        // State-only deltas do not mutate rows.
        break;
    }
  }
  // O(1) sanity checks: history prefix unchanged at its boundary and the tail still non-empty.
  if (nextRows.length <= historyLength) return;
  if (historyLength > 0 && nextRows[historyLength - 1] !== previous.history[historyLength - 1]) return;
  if (nextRows[historyLength]?.rowId !== tailStartRowId) return;
  rowsPartitionStats.advanced += 1;
  rowsPartitions.set(nextRows, {
    history: previous.history,
    tail: nextRows.slice(historyLength),
  });
}

/**
 * Partition for a fresh `rows` array that the store did not advance (for example a transcript-view
 * filter result). Reuses `previous.history` when the previous tail held one turn, every new row past
 * the history still belongs to it, and the history prefix matches by reference; otherwise splits.
 */
export function resolveConversationRowsPartition(
  rows: readonly ConversationRow[],
  previous: ConversationRowsPartition | null,
): ConversationRowsPartition {
  if (rowsPartitions.has(rows) || !previous) {
    return getConversationRowsPartition(rows);
  }
  const historyLen = previous.history.length;
  const tailTurnId = previous.tail[0]?.turnId;
  if (historyLen === 0 || tailTurnId === undefined || rows.length <= historyLen) {
    return getConversationRowsPartition(rows);
  }
  for (let index = 1; index < previous.tail.length; index += 1) {
    if (previous.tail[index]?.turnId !== tailTurnId) {
      return getConversationRowsPartition(rows);
    }
  }
  for (let index = historyLen; index < rows.length; index += 1) {
    if (rows[index]?.turnId !== tailTurnId) {
      return getConversationRowsPartition(rows);
    }
  }
  rowsPartitionStats.historyRowsVisited += historyLen;
  for (let index = 0; index < historyLen; index += 1) {
    if (rows[index] !== previous.history[index]) {
      return getConversationRowsPartition(rows);
    }
  }
  rowsPartitionStats.comparedReuse += 1;
  const partition = { history: previous.history, tail: rows.slice(historyLen) };
  rowsPartitions.set(rows, partition);
  return partition;
}

/**
 * Splits `rows` so `tail` starts at the first row of the last turn, expanding leftward if any
 * row in `tail` belongs to a turn that appeared earlier. Guarantees disjoint turn IDs between
 * `history` and `tail` so turn-grouped derivations can compute each half independently.
 */
function splitConversationRows(rows: readonly ConversationRow[]): ConversationRowsPartition {
  const last = rows.at(-1);
  if (!last) return EMPTY_ROWS_PARTITION;
  rowsPartitionStats.fullSplits += 1;
  rowsPartitionStats.historyRowsVisited += rows.length;
  const firstIndexByTurnId = new Map<string, number>();
  rows.forEach((row, index) => {
    if (!firstIndexByTurnId.has(row.turnId)) firstIndexByTurnId.set(row.turnId, index);
  });
  let start = firstIndexByTurnId.get(last.turnId)!;
  let checkedFrom = rows.length;
  while (start < checkedFrom) {
    let nextStart = start;
    for (let index = start; index < checkedFrom; index += 1) {
      nextStart = Math.min(nextStart, firstIndexByTurnId.get(rows[index]!.turnId)!);
    }
    checkedFrom = start;
    start = nextStart;
  }
  return { history: rows.slice(0, start), tail: rows.slice(start) };
}

/**
 * The outside store (useSyncExternalStore compatible with: subscribe + getState Return to Stable Reference).
 * The life cycle is SessionDataLayer Number (reference to number) + keep-warm), The components are not directly new.
 */
// Memory Diagnostic Calculator: Statistics Survival store Number and its rows.window The number and,
// It is used to observe the memory growth of window data. adding when building, close() time to remove.
const liveProjectionStores = new Set<ConversationProjectionStore>();
export function readProjectionDiagnostics() {
  let rows = 0;
  for (const store of liveProjectionStores) {
    rows += store.countProjectionRows();
  }
  return { stores: liveProjectionStores.size, rows };
}

export class ConversationProjectionStore {
  private state: ConversationStoreState = INITIAL_STATE;
  private readonly listeners = new Set<() => void>();
  private readonly modelTransitionListeners = new Set<
    (transition: SessionModelTransition) => void
  >();
  private observedModelTransitionEventId: string | null = null;
  // Subscription Generation: Combined connect Only recognizing the latest generation, the end result is immediately withdrawn from the defense server hanging.
  private generation = 0;
  // The first subscription has not yet been received ACK The time, runtime available Only the normal completion signal of the current start process;
  // Record the number of passes, to avoid life cycle notifications re-start connect, Made with topic Substitute the contest.
  private connectInFlight = 0;
  /**
   * subscribe ACK mode Permanent to the first generation logical frame; You can’t depend only on synchronization activate The Stack,
   * because notification can be ACK Promise resolve After the arrival.
   */
  private awaitingInitial: { subscriptionId: string; mode: "snapshot" | "resume" } | null = null;
  /** current subscription Is it old? applied base or the present logical frame The water level is effective. */
  private subscriptionHasAppliedBase = false;
  private recovery: {
    subscriptionId: string;
    requestInFlight: boolean;
    ackReceived: boolean;
    validFrameSeen: boolean;
    upgradePending: boolean;
    ackMode: "snapshot" | "resume" | null;
    forceSnapshot: boolean;
    postRecoveryGapPending: boolean;
    frameDeadline: ReturnType<typeof setTimeout> | null;
    /** This flight was started for a deterministic content fault: its terminal code is contentRejected. */
    contentFault: boolean;
  } | null = null;
  private readonly offAssemblyFault: () => void;
  private readonly offRuntimeRestart: (() => void) | null = null;
  private readonly offRuntimeLifecycle: (() => void) | null = null;
  private runtimeRecycleRetryTimer: ReturnType<typeof setTimeout> | null = null;
  private runtimeRecycleRetryAttempt = 0;
  private sessionOpenRendererTiming: SessionOpenRendererTiming = {};
  private initialSubscribeAckAt: number | null = null;
  private planQueryInFlight = false;
  private planQueryPending = false;
  /** accepted input of projection confirmation watchdog; Not carrying orders, nor costly facts. */
  private readonly acceptedInputProjectionTimers = new Map<string, ReturnType<typeof setTimeout>>();
  // hydrated/not-enough-queries End cache. Used only to
  // logEpoch Effective, the same epoch Added to real-user query It is permanent. add now
  // directoryRevision — real-user query additional extension will
  // increase revision, the end-of-the-country failure to detect.
  private turnNavigatorHydrationTerminal:
    | (Extract<
        ConversationTurnNavigatorHydrationResult,
        { status: "hydrated" | "not-enough-queries" }
      > & { directoryRevision: number })
    | null = null;
  private closed = false;

  constructor(
    readonly topic: string,
    private readonly transport: ConversationTransport,
  ) {
    liveProjectionStores.add(this);
    this.offAssemblyFault = transport.onAssemblyFault((fault) => {
      if (fault.topic === this.topic) {
        this.handleAssemblyFault(fault.subscriptionId, fault.deliveryKind, fault.reasonCode);
      }
    });
    // runtime The change ( CLI Process change) by sessionsIndexStore The agreement is priority lifecycle: dispose
    // Only there unavailable can be observed, onRuntimeRestart waiting
    // for a new process spawn — it may never be possible to start.
    if (transport.onRuntimeLifecycle) {
      this.offRuntimeLifecycle = transport.onRuntimeLifecycle((state) => {
        if (state === "available") this.handleRuntimeAvailable();
        else this.handleRuntimeUnavailable();
      });
      // Proxy handoff not runtime change, only restart the channel carries
      // the meaning —
      // ReplaceableConversationTransport.replace() Only broadcast runtimeRestartListeners, Not sending anything
      // lifecycle If this is because of"2 Choice 1"completely abandoned restart The corridor, the distance workspace of proxy Change of Generation
      // No one receives: replace() already best-effort Returning the old proxy The subscription, store But stop live + previous
      // subscriptionId, The silence is interrupted and unhealthy.
      // Only recognize transportReplaced Two are not overlaped: the bottom runtime restart by bindRuntimeRestartListener
      // The transfer time is listener()(reason for undefined), has been lifecycle of available to take over.
      this.offRuntimeRestart = transport.onRuntimeRestart((reason) => {
        if (reason !== "transportReplaced") return;
        this.handleRuntimeRestart(reason);
      });
    } else {
      this.offRuntimeRestart = transport.onRuntimeRestart((reason) =>
        this.handleRuntimeRestart(reason),
      );
    }
  }

  getState(): ConversationStoreState {
    return this.state;
  }

  getSessionOpenRendererTiming(): SessionOpenRendererTiming {
    return { ...this.sessionOpenRendererTiming };
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  onOnlineModelTransition(listener: (transition: SessionModelTransition) => void): () => void {
    this.modelTransitionListeners.add(listener);
    return () => this.modelTransitionListeners.delete(listener);
  }

  private setState(patch: Partial<ConversationStoreState>): void {
    this.state = { ...this.state, ...patch };
    for (const listener of this.listeners) listener();
  }

  /**
   * Started/Repeat the subscription. base taken from the present snapshot Water level (water level is not variable: only when the time is actually held)
   * the condition of consistency); forceSnapshot used resume The rest of the cage, lost base to the full amount.
   */
  async connect(
    options: {
      forceSnapshot?: boolean;
      initialOverflowRetry?: boolean;
      rendererPrepareStartedAt?: number;
    } = {},
  ): Promise<void> {
    if (this.closed) return;
    const generation = ++this.generation;
    this.discardRecovery();
    const snapshot = options.forceSnapshot ? null : this.state.snapshot;
    const connectStartedAt = options.rendererPrepareStartedAt ?? monotonicNow();
    const subscribeStartedAt = monotonicNow();
    logger.lifecycle.info("v4 conversation store connect started", {
      event: "v4.conversation.store.connect.started",
      generation,
      hasBase: Boolean(snapshot),
      module: "ui.v4.conversation_projection_store",
      status: "started",
      topic: this.topic,
    });
    this.sessionOpenRendererTiming = {
      rendererPrepareMs: roundedDuration(connectStartedAt, subscribeStartedAt),
    };
    this.initialSubscribeAckAt = null;
    this.connectInFlight += 1;
    this.setState({ status: "connecting", rendererTiming: this.sessionOpenRendererTiming });
    try {
      const result = await this.transport.subscribe({
        topic: this.topic,
        base: snapshot ? { logEpoch: snapshot.logEpoch, seq: snapshot.seq } : undefined,
      });
      if (generation !== this.generation || this.closed) {
        // Expired Generations: This subscription has not been consumed by anyone and is immediately withdrawn.
        logger.lifecycle.warn("v4 conversation store connect ACK became stale", {
          event: "v4.conversation.store.connect.stale_ack",
          generation,
          currentGeneration: this.generation,
          module: "ui.v4.conversation_projection_store",
          status: "failed",
          subscriptionId: result.ack.subscriptionId,
          topic: this.topic,
        });
        void this.transport.unsubscribe(result.ack.subscriptionId);
        return;
      }
      // on line fault.subscription.notOwned Causes of Death: connect() Only at the start
      // discardRecovery, subscribe ACK of await Old subscriptions in the window may still be created same-sub recovery;
      // while host scope in the new ACK remember() The time has been ownershipKey Silence to remove the old subscription, the recovery
      // On the way resync destined to be notOwned the success of the new
      // generation is abandoning the old recovery — the new subscription
      // initial
      // The atom will replace the entire projection, the old recovery flow is meaningless; otherwise it will be late to fail live treat the new subscription as error.
      this.discardRecovery();
      this.runtimeRecycleRetryAttempt = 0;
      this.initialSubscribeAckAt = monotonicNow();
      this.setState({
        status: "live",
        subscriptionId: result.ack.subscriptionId,
        lastError: null,
        openTiming: result.ack.openTiming,
      });
      this.subscriptionHasAppliedBase = Boolean(
        snapshot && result.ack.mode === "resume" && result.ack.logEpoch === snapshot.logEpoch,
      );
      // Public result It is already ACK-only; initial and online United to go notification.
      // subscriptionId must first enter store, activate To release the same thing in sync read in the temporary own initial.
      this.awaitingInitial = {
        subscriptionId: result.ack.subscriptionId,
        mode: result.ack.mode,
      };
      this.transport.activate(result.ack.subscriptionId);
      logger.lifecycle.info("v4 conversation store connect completed", {
        durationMs: roundedDuration(subscribeStartedAt, monotonicNow()),
        event: "v4.conversation.store.connect.completed",
        generation,
        logEpoch: result.ack.logEpoch,
        mode: result.ack.mode,
        module: "ui.v4.conversation_projection_store",
        status: "completed",
        subscriptionId: result.ack.subscriptionId,
        topic: this.topic,
      });
    } catch (error) {
      if (generation !== this.generation || this.closed) return;
      const message = error instanceof Error ? error.message : String(error);
      this.awaitingInitial = null;
      this.subscriptionHasAppliedBase = false;
      if (
        message.includes("fault.subscription.initialFrameStagingOverflow") &&
        !options.initialOverflowRetry
      ) {
        // ACK Previous physical batch is missing, active same-sub It does not exist; only fresh
        // subscribe forced snapshot. Automatically, to avoid abnormalities peer causes a retry storm.
        await this.connect({ forceSnapshot: true, initialOverflowRetry: true });
        return;
      }
      if (this.scheduleRuntimeRecycleRetry(error, generation)) {
        logger.lifecycle.warn("v4 conversation store connect retry scheduled", {
          durationMs: roundedDuration(subscribeStartedAt, monotonicNow()),
          errorMessage: message,
          event: "v4.conversation.store.connect.retry_scheduled",
          generation,
          module: "ui.v4.conversation_projection_store",
          status: "retrying",
          topic: this.topic,
        });
        logger.warn(`[v4-store] subscribe ${this.topic} being runtime Closed, disconnected and disconnected: ${message}`);
        return;
      }
      logger.lifecycle.warn("v4 conversation store connect failed", {
        durationMs: roundedDuration(subscribeStartedAt, monotonicNow()),
        errorMessage: message,
        event: "v4.conversation.store.connect.failed",
        generation,
        module: "ui.v4.conversation_projection_store",
        status: "failed",
        topic: this.topic,
      });
      logger.warn(`[v4-store] subscribe ${this.topic} failed: ${message}`);
      this.setState({ status: "error", lastError: message });
    } finally {
      this.connectInFlight -= 1;
    }
  }

  private clearRuntimeRecycleRetry(): void {
    if (this.runtimeRecycleRetryTimer === null) return;
    clearTimeout(this.runtimeRecycleRetryTimer);
    this.runtimeRecycleRetryTimer = null;
  }

  /**
   * runtime Generations Caused subscribe Failure: to keep connecting And there is a limit to avoid re-connection.
   * return true He said he took over this failure, the calling party should not fall again error.
   */
  private scheduleRuntimeRecycleRetry(error: unknown, generation: number): boolean {
    if (!isRuntimeRecycleError(error)) return false;
    return this.scheduleRuntimeRecycleReconnect(generation);
  }

  /**
   * There is a limit to avoid re-connection. re-abonnement go start-if-needed (orvletAgentService.subscribeConversationV4),
   * You can start the lust yourself runtime pull up — this is available
   * the only path to self-healing is never reached.
   * return true The calling party has not to fall again error.
   */
  private scheduleRuntimeRecycleReconnect(generation: number): boolean {
    if (this.closed) return false;
    const delayMs = RUNTIME_RECYCLE_RETRY_DELAYS_MS[this.runtimeRecycleRetryAttempt];
    if (delayMs === undefined) return false;
    this.runtimeRecycleRetryAttempt += 1;
    this.clearRuntimeRecycleRetry();
    // retain the old snapshot: During the change of generations, the projections were not contaminated, and successfully re-connecting the atomic replacement.
    this.setState({ status: "connecting" });
    this.runtimeRecycleRetryTimer = setTimeout(() => {
      this.runtimeRecycleRetryTimer = null;
      if (this.closed || generation !== this.generation) return;
      void this.connect();
    }, delayMs);
    return true;
  }

  /** workspace-dispose Location: Old runtime It is dead, the new is not yet, and no subscription can be repeated. */
  private handleRuntimeUnavailable(): void {
    if (this.closed) return;
    this.clearRuntimeRecycleRetry();
    this.discardRecovery();
    this.awaitingInitial = null;
    this.subscriptionHasAppliedBase = false;
    this.generation += 1;
    // previous subscriptionId It belongs to dead runtime, No more unsubscribe (host Side of owner It has failed).
    this.setState({ status: "connecting", subscriptionId: null });
    // not only dormant Wait available: agent and the start, dispose When no one pulls up the signal never reaches,
    // The panel will turn permanently. removing the rebound itself will pull up runtime; available First, it is re-set and immediately re-connected.
    if (this.scheduleRuntimeRecycleReconnect(this.generation)) return;
    // The extent is exhausted ( runtime Repeated recycling: must fall error The “reconnect” entrance,
    // otherwise connecting none timer It is a permanent turn, not even a manual re-examination.
    this.setState({ status: "error", lastError: RUNTIME_RECYCLED_ERROR });
  }

  /** New runtime Ready to: with onRuntimeRestart Similarly, carry the original water level re-abonnement. */
  private handleRuntimeAvailable(): void {
    if (this.closed) return;
    this.clearRuntimeRecycleRetry();
    this.runtimeRecycleRetryAttempt = 0;
    if (this.connectInFlight > 0) {
      // Cold start spawn will be first subscribe ACK
      // Back to Radio available. If here immediately again connect, The service will be the same connection/topic
      // Replacement of old subscriptions; old ACK The local intergenerational defence was immediately withdrawn, the first-time delivery was present in competition, and the panel could be permanently without a quick picture.
      // Currently on the way connect It is already responsible for completing this launch and there is no need to repeat the subscription.
      return;
    }
    this.handleRuntimeRestart("runtimeRestart");
  }

  /** The manual re-test entry after the subscription fails ( pane the destination of the layer's Reconnect button). */
  retry(): Promise<void> {
    this.clearRuntimeRecycleRetry();
    this.runtimeRecycleRetryAttempt = 0;
    return this.connect();
  }

  /** row command/query of epoch/entity authority Failure and reuse same-sub recovery and to compare. */
  recoverFromStaleAuthority(): void {
    this.requestRecovery();
  }

  /** SessionDataLayer The route from the entrance. */
  handleFrame(
    frame: ConversationTopicFrame,
    delivery?: { deliveryKind: TopicFrameDeliveryKind },
  ): void {
    if (this.closed) return;
    // Intergenerational protection: the old subscription is delayed until it is left directly.
    if (frame.subscriptionId !== this.state.subscriptionId) return;
    const awaitingInitial =
      this.awaitingInitial?.subscriptionId === frame.subscriptionId ? this.awaitingInitial : null;
    const deliveryKind = delivery?.deliveryKind ?? "online";
    const frameReceivedAt = monotonicNow();
    // RPC The time order cannot prove the purpose. only publisher Signed by initial only consume
    // awaitingInitial; recovery This state must be eliminated and avoided recovery gap being wrongly judged
    // original subscribe gap and change new subId. Late to online duplicate Do not use any door.
    const initial = deliveryKind === "initial" ? awaitingInitial : null;
    if (initial || (deliveryKind === "recovery" && awaitingInitial)) {
      this.awaitingInitial = null;
    }
    if (deliveryKind === "online" && this.recovery && frame.payload.kind === "snapshot") {
      // online overflow snapshot It is a state of full authority, which can be established applied base; But it does not fill
      // recovery delivery, flight Waiting for yours recovery frame/ACK and receiving.
      this.applyFrame(frame, { subscribeMode: null, recovery: false, online: true });
      return;
    }
    if (deliveryKind === "online" && this.recovery) {
      // recovery reservation after that online Possibly with ACK same read Arrival; in recovery
      // logical frame already apply Not to repeat online, ACK It must be opened again when receiving successor flight.
      if (frame.toSeq > (this.state.snapshot?.seq ?? 0)) {
        this.recovery.postRecoveryGapPending ||= this.recovery.validFrameSeen;
      }
      return;
    }
    if (frame.payload.kind === "deltas" && !this.subscriptionHasAppliedBase) {
      // ACK(snapshot) not formed applied base; initial Lost even after the number fromSeq rightly
      // to the old projection, You can’t bring the new epoch delta to the old state.
      this.requestRecovery(deliveryKind === "recovery");
      return;
    }
    this.applyFrame(frame, {
      subscribeMode: initial?.mode ?? null,
      recovery: deliveryKind === "recovery",
      online: deliveryKind === "online",
      frameReceivedAt,
    });
  }

  private applyFrame(
    frame: ConversationTopicFrame,
    context: {
      subscribeMode: "snapshot" | "resume" | null;
      recovery: boolean;
      online: boolean;
      frameReceivedAt?: number;
    },
  ): void {
    if (frame.payload.kind === "snapshot") {
      const hadAppliedBase = this.subscriptionHasAppliedBase;
      logSubagentProjectionTransition(
        this.topic,
        this.state.snapshot,
        frame.payload.snapshot,
        "snapshot",
      );
      // The Rules 1: Replace the whole, throw out everything in your hand and replace the new.
      this.setState({
        snapshot: frame.payload.snapshot,
        planDirectoryRevision: this.state.planDirectoryRevision + 1,
        // snapshot After total replacement real-user query The collection may have changed, and the terminal cache must fail.
        turnNavigatorDirectoryRevision: this.state.turnNavigatorDirectoryRevision + 1,
      });
      this.subscriptionHasAppliedBase = true;
      this.reconcileOptimistic(frame.payload.snapshot);
      this.reconcileAcceptedInputProjection(frame.payload.snapshot);
      // initial when lost, publisher Allowed Complete online snapshot Build the first
      // applied base; The permanent transition You may not be able to take a new event in real time before this subscription.
      // The first is to observe the line, followed by online The jump to notify pane.
      this.observeModelTransition(frame.payload.snapshot, context.online && hadAppliedBase);
      if (context.subscribeMode !== null && context.frameReceivedAt !== undefined) {
        const snapshotAppliedAt = monotonicNow();
        this.sessionOpenRendererTiming = {
          ...this.sessionOpenRendererTiming,
          ...(this.initialSubscribeAckAt === null
            ? {}
            : {
                initialFrameTransportMs: roundedDuration(
                  this.initialSubscribeAckAt,
                  context.frameReceivedAt,
                ),
              }),
          rendererSnapshotApplyMs: roundedDuration(context.frameReceivedAt, snapshotAppliedAt),
          snapshotAppliedAt,
        };
        this.setState({ rendererTiming: this.sessionOpenRendererTiming });
      }
      if (context.recovery) this.markRecoveryFrameSeen();
      return;
    }
    const current = this.state.snapshot;
    // The Rules 2a: Late to/duplicate logical frame Always silent, if it is ACK after the aligned
    // recovery `(N,N]`, It is only the word flight, Not repeated apply.
    if (current && frame.toSeq <= current.seq) {
      if (context.recovery) this.markRecoveryFrameSeen();
      return;
    }
    if (!current || frame.fromSeq !== current.seq) {
      // The Rules 2: Not to mention, the state itself is still seq=current.seq The moment of the consistency (this is not touching it),
      // therefore base it is still legal — re-abonnement to allow the
      // server decision to be renewed or full; if the file break occurs in
      // subscribe of
      // resume Renewal on the link (server end has decided once yet unconnected), lost base forced snapshot The cycle.
      logger.warn(
        `[v4-store] ${this.topic} Cut the archive fromSeq=${frame.fromSeq} local=${current?.seq ?? "none"}, Reabonnement`,
      );
      if (context.subscribeMode !== null) {
        // fresh subscribe of resume initial Replacement, replacement of subscription snapshot; active
        // subscription of online/recovery gap and keep same-sub.
        void this.connect({ forceSnapshot: true });
      } else {
        this.requestRecovery(context.recovery);
      }
      return;
    }
    const applied = applyConversationDeltas(current, frame.payload.deltas);
    // seq to the water level, delta The application ends to the right end point.
    const next = { ...applied, seq: frame.toSeq };
    // Carry the frozen history partition forward before listeners read the new window (row 3315).
    advanceConversationRowsPartition(current.rows.window, next.rows.window, frame.payload.deltas);
    logSubagentProjectionTransition(this.topic, current, next, "deltas");
    const removedFromRowId = frame.payload.deltas.reduce<number | null>(
      (earliest, delta) =>
        delta.op === "row.removed"
          ? Math.min(earliest ?? delta.fromRowId, delta.fromRowId)
          : earliest,
      null,
    );
    this.setState({
      snapshot: next,
      // row.removed The authority has been given to cut the boundaries, which can be synchronized to remove the old branch program in the cache directory;
      // Complete query Responsible for Repair wire tail In addition, but still belongs to the current branch’s early plans.
      ...(removedFromRowId === null
        ? {}
        : {
            sessionPlans: this.state.sessionPlans.filter((row) => row.rowId < removedFromRowId),
          }),
      ...(shouldInvalidatePlanDirectory(frame)
        ? { planDirectoryRevision: this.state.planDirectoryRevision + 1 }
        : {}),
      // real-user query Added to ( row.appended/row.upserted in fate realUser userInput,
      // or row.removed Increased navigation list revision, Making the terminal cache failure enables re-detection.
      ...(shouldInvalidateTurnNavigatorDirectory(frame)
        ? {
            turnNavigatorDirectoryRevision: this.state.turnNavigatorDirectoryRevision + 1,
          }
        : {}),
    });
    this.subscriptionHasAppliedBase = true;
    this.reconcileOptimistic(next);
    this.reconcileAcceptedInputProjection(next);
    this.observeModelTransition(next, context.online);
    if (context.recovery) this.markRecoveryFrameSeen();
  }

  private observeModelTransition(snapshot: ConversationSnapshot, online: boolean): void {
    const transition = snapshot.modelTransition;
    const eventId = transition?.eventId ?? null;
    if (eventId === this.observedModelTransitionEventId) return;
    // Permanent transition will follow initial/recovery snapshot Replacement; if there is only toast time recording ID,
    // The following normal online snapshot They will take the old fallback The new incident is misleading. all legal firms are updated to observe the base line,
    // First time in real time online The move is to inform the current client.
    this.observedModelTransitionEventId = eventId;
    if (!online || !transition) return;
    for (const listener of this.modelTransitionListeners) listener(transition);
  }

  /** physical assembly fault: previous projection to be visible, active sub on single-flight to recover. */
  handleAssemblyFault(
    subscriptionId: string,
    deliveryKind?: TopicFrameDeliveryKind,
    reasonCode?: string,
  ): void {
    if (this.closed || subscriptionId !== this.state.subscriptionId) return;
    if (
      this.awaitingInitial?.subscriptionId === subscriptionId &&
      (deliveryKind === "initial" || deliveryKind === "recovery" || deliveryKind === undefined)
    ) {
      this.awaitingInitial = null;
    }
    // A deterministic content fault skips the transient ladder: a resume would resend the same
    // rejected deltas. Go straight to the forced snapshot, the only step that can produce different
    // bytes, and stop if that is rejected too (specs/dynamic-workflows.md, "Content-rejected wire frames").
    if (isDeterministicContentFault(reasonCode)) {
      this.requestRecovery(true, { contentFault: true });
      return;
    }
    // Lack of/fake deliveryKind will be undefined typed fault Arrival; if recovery It is on the way,
    // must fail closed/Upgrade, not to be bad recovery when normal burst Then forever wait.
    const recoveryFault =
      deliveryKind === "recovery" || (deliveryKind === undefined && this.recovery !== null);
    if (deliveryKind === "online" && this.recovery) {
      this.recovery.postRecoveryGapPending ||= this.recovery.validFrameSeen;
      return;
    }
    this.requestRecovery(recoveryFault);
  }

  private requestRecovery(recoveryEvent = false, options: { contentFault?: boolean } = {}): void {
    if (this.closed) return;
    const subscriptionId = this.state.subscriptionId;
    if (!subscriptionId) {
      void this.connect({ forceSnapshot: true });
      return;
    }
    const contentFault = options.contentFault === true;
    const existing = this.recovery;
    if (existing) {
      // Once a flight saw a content fault, its terminal code stays contentRejected.
      if (contentFault) existing.contentFault = true;
      if (!recoveryEvent) return;
      if (existing.forceSnapshot) {
        this.failRecovery("fault.subscription.recoveryFailed");
        return;
      }
      // recovery logical/fault may be earlier than ACK Promise continuation; Remember the intention of upgrading
      // ACK=resume immediately after force snapshot. Normal burst gap Do not set this label.
      if (existing.requestInFlight || !existing.ackReceived) {
        existing.upgradePending = true;
        return;
      }
      if (existing.ackMode === "resume") this.issueRecovery(existing, true);
      else this.failRecovery("fault.subscription.recoveryFailed");
      return;
    }
    const recovery = {
      subscriptionId,
      requestInFlight: false,
      ackReceived: false,
      validFrameSeen: false,
      upgradePending: false,
      ackMode: null,
      forceSnapshot: false,
      postRecoveryGapPending: false,
      frameDeadline: null,
      contentFault,
    };
    this.recovery = recovery;
    // A content fault skips the resume step and forces a snapshot; transient faults try resume first.
    this.issueRecovery(recovery, contentFault);
  }

  private issueRecovery(
    recovery: NonNullable<ConversationProjectionStore["recovery"]>,
    forceSnapshot: boolean,
  ): void {
    this.clearRecoveryDeadline(recovery);
    const snapshot = this.state.snapshot;
    const effectiveForceSnapshot = forceSnapshot || !this.subscriptionHasAppliedBase;
    recovery.requestInFlight = true;
    recovery.ackReceived = false;
    recovery.ackMode = null;
    recovery.upgradePending = false;
    recovery.validFrameSeen = false;
    recovery.forceSnapshot = effectiveForceSnapshot;
    recovery.postRecoveryGapPending = false;
    void this.transport
      .resync({
        subscriptionId: recovery.subscriptionId,
        base:
          this.subscriptionHasAppliedBase && snapshot
            ? { logEpoch: snapshot.logEpoch, seq: snapshot.seq }
            : null,
        ...(effectiveForceSnapshot ? { forceSnapshot: true } : {}),
      })
      .then((result) => {
        if (this.closed || this.recovery !== recovery) return;
        if (result.ack.subscriptionId !== recovery.subscriptionId) {
          throw new Error("fault.subscription.resyncGenerationMismatch");
        }
        recovery.requestInFlight = false;
        recovery.ackReceived = true;
        recovery.ackMode = result.ack.mode;
        this.settleRecovery(recovery);
      })
      .catch((error) => {
        if (this.closed || this.recovery !== recovery) return;
        this.clearRecoveryDeadline(recovery);
        this.recovery = null;
        const message = error instanceof Error ? error.message : String(error);
        logger.warn(`[v4-store] resync ${this.topic} failed: ${message}`);
        if (message.includes("fault.subscription.notOwned")) {
          // The online event: notOwned Some people have not recognized this subscription
          // ownership (scope Changes in silence, wrong place unsubscribe It is uncertainty, it is uncertain
          // Not an instant failure; stop error When a manual recommence is done, the session is permanently stuck snapshot Still consistent
          // Projects, carry the current water level fresh subscribe Decision by the Service resume/snapshot (04-sync The Rules 3),
          // Complete self-healing. only right notOwned A special judgment, avoiding instant mistakes caused a rebound storm.
          void this.connect();
          return;
        }
        this.setState({ status: "error", lastError: message });
      });
  }

  private markRecoveryFrameSeen(): void {
    const recovery = this.recovery;
    if (!recovery) return;
    recovery.validFrameSeen = true;
    this.settleRecovery(recovery);
  }

  private settleRecovery(recovery: NonNullable<ConversationProjectionStore["recovery"]>): void {
    if (this.recovery !== recovery || !recovery.ackReceived || recovery.requestInFlight) return;
    if (recovery.upgradePending) {
      this.clearRecoveryDeadline(recovery);
      if (!recovery.forceSnapshot && recovery.ackMode === "resume") {
        this.issueRecovery(recovery, true);
      } else {
        this.failRecovery("fault.subscription.recoveryFailed");
      }
      return;
    }
    if (recovery.validFrameSeen) {
      this.clearRecoveryDeadline(recovery);
      if (recovery.postRecoveryGapPending) {
        this.issueRecovery(recovery, false);
      } else {
        this.recovery = null;
      }
      return;
    }
    if (recovery.frameDeadline) return;
    recovery.frameDeadline = setTimeout(() => {
      recovery.frameDeadline = null;
      if (this.closed || this.recovery !== recovery || recovery.validFrameSeen) return;
      if (!recovery.forceSnapshot) this.issueRecovery(recovery, true);
      else
        this.failRecovery("fault.subscription.recoveryFrameTimedOut", { contentEligible: false });
    }, PROTOCOL_V4_LIMITS.logicalFrameAssemblyTimeoutMs);
  }

  private clearRecoveryDeadline(
    recovery: NonNullable<ConversationProjectionStore["recovery"]>,
  ): void {
    if (!recovery.frameDeadline) return;
    clearTimeout(recovery.frameDeadline);
    recovery.frameDeadline = null;
  }

  private discardRecovery(): void {
    if (this.recovery) this.clearRecoveryDeadline(this.recovery);
    this.recovery = null;
  }

  /**
   * `contentEligible: false` is for the timeout: a missing recovery frame is a transport symptom and
   * is not relabeled contentRejected even when the flight started with a content fault.
   */
  private failRecovery(reasonCode: string, options: { contentEligible?: boolean } = {}): void {
    if (!this.recovery) return;
    const contentFault = this.recovery.contentFault && options.contentEligible !== false;
    const code = contentFault ? SUBSCRIPTION_CONTENT_REJECTED : reasonCode;
    this.discardRecovery();
    logger.warn(`[v4-store] ${this.topic} recovery fail-closed: ${code}`);
    this.setState({ status: "error", lastError: code });
  }

  private handleRuntimeRestart(reason?: "runtimeRestart" | "transportReplaced"): void {
    if (this.closed) return;
    // transport The old has failed ownership/assembler; previous transport/runtime subId No more unsubscribe,
    // Directly fresh subscribe, retain the old snapshot until the new snapshot Substitute of atoms.
    this.generation += 1;
    this.discardRecovery();
    this.awaitingInitial = null;
    this.subscriptionHasAppliedBase = false;
    this.setState({ status: "connecting", subscriptionId: null });
    // proxy handoff Not equal CLI runtime Restarted and compulsory snapshot The user will be charged
    // older rows Replacement back tail window. handoff retain consistency projection Water level, by service
    // logEpoch/seq Decision resume or snapshot; actual runtime restart still keep full subscribe.
    if (reason === "transportReplaced") void this.connect();
    else void this.connect({ forceSnapshot: true });
  }

  /**
   * loadOlder: With the window head behavior signs to the upward one window history line and pre-insert.
   * - Single flight: repeated calls during the journey no-op (loadingOlder Preventing the entry;
   * - Read the protection: atLogEpoch ≠ Current Photo epoch The result is completely dismissed (through CLI to reboot;
   * - Combined with rowId Key to: with subscription flow row.upserted/removed The natural consistency,
   *   Arrived during the journey delta They are not affected (they are only moving) ≥ The first window).
   */
  async loadOlder(limit: number = PROTOCOL_V4_LIMITS.snapshotTailWindowRows): Promise<void> {
    if (this.closed || this.state.loadingOlder) return;
    const snapshot = this.state.snapshot;
    if (!hasOlderRows(snapshot) || !snapshot) return;
    const sessionId = parseConversationTopic(this.topic);
    if (!sessionId) return;
    const beforeRowId = snapshot.rows.window[0]?.rowId;
    if (beforeRowId === undefined) return;
    this.setState({ loadingOlder: true });
    try {
      const result = await this.transport.rowsRange({
        sessionId,
        beforeRowId,
        limit,
      });
      if (this.closed) return;
      const current = this.state.snapshot;
      if (!current || result.atLogEpoch !== current.logEpoch) {
        logger.warn(
          `[v4-store] ${this.topic} rows/range The age is not matched ( ${result.atLogEpoch}), The whole abandoned`,
        );
        return;
      }
      // In the course of the trip ( row.removed Cut off / snapshot resync The total replacement)→ The result is abolished,
      // Avoid the removal of the historical line that has been removed from the authority side; the next trigger is re-tracked by a new window.
      if (current.rows.window[0]?.rowId !== beforeRowId) return;
      const window = mergeOlderRows(current.rows.window, result.rows);
      if (window === null) return;
      this.setState({
        snapshot: { ...current, rows: { ...current.rows, window } },
      });
    } catch (error) {
      // query read-only and reissued: failure to enter error Leave it to the next time to re-examinate.
      logger.warn(
        `[v4-store] rowsRange ${this.topic} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      if (!this.closed) this.setState({ loadingOlder: false });
    }
  }

  /**
   * Read-only full history for export (specs/conversation-export.md): reads every row through the same
   * rows/range gateway the owning agent uses for a signed receipt, never the displayed window (which may
   * still hold optimistic rows). Returns null when the log epoch or watermark changes underneath.
   */
  async readAllRowsForExport(): Promise<ConversationRow[] | null> {
    const snapshot = this.state.snapshot;
    if (this.closed || !snapshot) return null;
    const sessionId = parseConversationTopic(this.topic);
    if (!sessionId) return null;
    const stamp = (value: { atLogEpoch: string; atSeq: number; atRevision: number }) =>
      JSON.stringify([value.atLogEpoch, value.atSeq, value.atRevision]);
    let cursor = await this.transport.rowsRange({
      sessionId,
      limit: PROTOCOL_V4_LIMITS.rowsRangeMaxLimit,
    });
    if (this.closed || cursor.atLogEpoch !== snapshot.logEpoch) return null;
    const expectedStamp = stamp(cursor);
    const rows = [...cursor.rows];
    while (cursor.hasMore) {
      const beforeRowId = cursor.rows[0]?.rowId;
      if (beforeRowId === undefined) return null;
      cursor = await this.transport.rowsRange({
        sessionId,
        beforeRowId,
        limit: PROTOCOL_V4_LIMITS.rowsRangeMaxLimit,
      });
      if (this.closed || stamp(cursor) !== expectedStamp || !cursor.rows.length
        || cursor.rows.some((row) => row.rowId >= beforeRowId)) return null;
      rows.unshift(...cursor.rows);
    }
    return rows;
  }

  /**
   * Full list of questions: along the same rows/range The touring signature has a current effective branch one-time.
   *
   * Problem navigation past direct scanning renderer of tail window, Therefore 1000 Turn Session Only
   * There are dozens of rounds that have been loaded. here it is read according to the protocol’s upper limit, but wait for the whole page to succeed only once snapshot,
   * Avoid every 200 Rebuild once timeline render units with two virtualizer.
   */
  async loadAllOlder(): Promise<ConversationTurnNavigatorHydrationResult> {
    const stale = (logEpoch = this.state.snapshot?.logEpoch ?? "unknown") => ({
      status: "stale" as const,
      logEpoch,
    });
    if (this.closed || this.state.loadingOlder) return stale();
    const snapshot = this.state.snapshot;
    if (!snapshot) return stale();
    // The end must match at the same time logEpoch and directoryRevision. logEpoch The journal of the day,
    // Not static content — real-user query additional extension will
    // increase revision it makes the terminal failure, allowing
    // re-detection.
    const directoryRevision = this.state.turnNavigatorDirectoryRevision;
    if (
      this.turnNavigatorHydrationTerminal?.logEpoch === snapshot.logEpoch &&
      this.turnNavigatorHydrationTerminal.directoryRevision === directoryRevision
    ) {
      return this.turnNavigatorHydrationTerminal;
    }
    if (!hasOlderRows(snapshot)) return stale(snapshot.logEpoch);
    const sessionId = parseConversationTopic(this.topic);
    const initialBeforeRowId = snapshot.rows.window[0]?.rowId;
    if (!sessionId || initialBeforeRowId === undefined) return stale(snapshot.logEpoch);

    const initialLogEpoch = snapshot.logEpoch;
    const preserveIncompleteLeadingTurn = shouldAutoLoadIncompleteLeadingTurn(snapshot, false);
    const pages: ConversationRow[][] = [];
    let beforeRowId = initialBeforeRowId;
    let committed = false;
    this.setState({ loadingOlder: true });
    logger.debug("[v4-store] The full list of questions begins to fill history rows", {
      beforeRowId,
      loadedRows: snapshot.rows.window.length,
      sessionId,
      totalRows: snapshot.rows.totalCount,
    });

    try {
      while (true) {
        const result = await this.transport.rowsRange({
          sessionId,
          beforeRowId,
          limit: PROTOCOL_V4_LIMITS.rowsRangeMaxLimit,
        });
        if (this.closed) return stale(initialLogEpoch);
        const current = this.state.snapshot;
        if (
          !current ||
          result.atLogEpoch !== initialLogEpoch ||
          current.logEpoch !== initialLogEpoch ||
          current.rows.window[0]?.rowId !== initialBeforeRowId
        ) {
          logger.warn("[v4-store] The full problem directory was completed during the projection mark failed, the whole set was thrown away", {
            currentBeforeRowId: current?.rows.window[0]?.rowId,
            expectedBeforeRowId: initialBeforeRowId,
            resultLogEpoch: result.atLogEpoch,
            sessionId,
          });
          return stale(initialLogEpoch);
        }

        const older = result.rows.filter((row) => row.rowId < beforeRowId);
        const nextBeforeRowId = older[0]?.rowId;
        if (nextBeforeRowId === undefined || nextBeforeRowId >= beforeRowId) {
          logger.warn("[v4-store] Complete question list rows/range Not advanced, stops with repairs", {
            beforeRowId,
            hasMore: result.hasMore,
            sessionId,
          });
          return { status: "retryable-failure", logEpoch: initialLogEpoch };
        }
        pages.push(older);
        beforeRowId = nextBeforeRowId;
        if (!result.hasMore) break;
      }

      const current = this.state.snapshot;
      if (
        !current ||
        current.logEpoch !== initialLogEpoch ||
        current.rows.window[0]?.rowId !== initialBeforeRowId
      ) {
        return stale(initialLogEpoch);
      }
      const olderRows = [...pages].reverse().flat();
      const realUserQueryCount = [...olderRows, ...current.rows.window].reduce(
        (count, row) => (row.kind === "userInput" && row.origin === "realUser" ? count + 1 : count),
        0,
      );
      if (realUserQueryCount < 2) {
        if (preserveIncompleteLeadingTurn) {
          const window = mergeOlderRows(current.rows.window, olderRows);
          if (window === null) return stale(initialLogEpoch);
          committed = true;
          this.setState({
            loadingOlder: false,
            snapshot: { ...current, rows: { ...current.rows, window } },
          });
          // navigator The authority needed to complete the first round rows, must be hidden rail Submit them first.
          logger.debug("[v4-store] The full list of questions is less than two query, Keep the first round rows", {
            loadedRows: window.length,
            pages: pages.length,
            sessionId,
          });
        }
        // wire snapshot Only keep the last 60 rows, tail In the 0/1 The line query cannot be proven
        // The whole branch is single query. The broad screen must be detected to the branch starting point; confirmation of the failure to combine the detection page after less than two,
        // Avoid for one not shown rail Keep the whole history permanent renderer projection.
        logger.debug("[v4-store] Less than two points after the full problem directory is detected query", {
          pages: pages.length,
          preservedIncompleteLeadingTurn: preserveIncompleteLeadingTurn,
          realUserQueryCount,
          sessionId,
        });
        const result = {
          status: "not-enough-queries" as const,
          logEpoch: initialLogEpoch,
          directoryRevision,
        };
        this.turnNavigatorHydrationTerminal = result;
        return result;
      }
      const window = mergeOlderRows(current.rows.window, olderRows);
      if (window === null) return stale(initialLogEpoch);
      committed = true;
      this.setState({
        loadingOlder: false,
        snapshot: { ...current, rows: { ...current.rows, window } },
      });
      logger.debug("[v4-store] The full history of the question catalogue rows The completion", {
        loadedRows: window.length,
        pages: pages.length,
        sessionId,
      });
      const result = {
        status: "hydrated" as const,
        logEpoch: initialLogEpoch,
        directoryRevision,
      };
      this.turnNavigatorHydrationTerminal = result;
      return result;
    } catch (error) {
      logger.warn(
        `[v4-store] Complete question list rowsRange ${this.topic} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return { status: "retryable-failure", logEpoch: initialLogEpoch };
    } finally {
      if (!this.closed && !committed) this.setState({ loadingOlder: false });
    }
  }

  /**
   * Failure to local revision Planned list of consultations.
   * The old plan may be earlier snapshot tail; at the same time edit/retry of row.removed will leave on the way
   * query It is immediately over and must be revision + epoch The double test, not to rewrite the old branch plan UI.
   */
  async refreshPlans(): Promise<void> {
    if (this.closed) return;
    if (this.planQueryInFlight) {
      this.planQueryPending = true;
      return;
    }
    const snapshot = this.state.snapshot;
    const sessionId = parseConversationTopic(this.topic);
    if (!snapshot || !sessionId) return;
    const requestedGeneration = this.generation;
    const requestedRevision = this.state.planDirectoryRevision;
    this.planQueryInFlight = true;
    this.setState({ plansLoading: true });
    try {
      const result = await this.transport.plans({ sessionId });
      if (this.closed) return;
      if (this.generation !== requestedGeneration) return;
      const current = this.state.snapshot;
      if (!current || current.logEpoch !== result.atLogEpoch) {
        return;
      }
      if (this.state.planDirectoryRevision !== requestedRevision) {
        this.planQueryPending = true;
        return;
      }
      this.setState({ sessionPlans: result.plans });
    } catch (error) {
      if (!this.closed) {
        logger.warn(
          `[v4-store] plans ${this.topic} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } finally {
      this.planQueryInFlight = false;
      if (!this.closed) this.setState({ plansLoading: false });
      if (this.planQueryPending && !this.closed) {
        this.planQueryPending = false;
        void this.refreshPlans();
      }
    }
  }

  /** Registration before the order overlay (pending/stopping to be shown). */
  markCommandPending(command: OptimisticCommand): void {
    if (this.closed) return;
    this.setState({
      optimisticCommands: [...this.state.optimisticCommands, command],
    });
  }

  /**
   * ACK accepted/duplicate After registration, enter the ”must be able to see in the authority projections” command.
   *
   * command RPC and conversation topic There are two separate routes; only receiving the follow-up
   * delta to find gap, if topic in ACK After it was silent, CLI Continuing to work, but UI Never to wait user row.
   * There is no fake news here, only re-use after a limited window same-sub recovery; Authority projection Once it appears
   * queue/user row, watchdog Accept immediately.
   */
  expectAcceptedInputProjection(commandId: string): void {
    if (this.closed || this.acceptedInputProjectionTimers.has(commandId)) return;
    const command = this.state.optimisticCommands.find((item) => item.commandId === commandId);
    if (!command || !ACCEPTED_INPUT_COMMAND_TYPES.has(command.type)) return;
    if (hasAcceptedInputProjection(this.state.snapshot, commandId)) {
      this.settleCommand(commandId);
      return;
    }
    const timer = setTimeout(() => {
      this.acceptedInputProjectionTimers.delete(commandId);
      if (
        this.closed ||
        !this.state.optimisticCommands.some((item) => item.commandId === commandId)
      ) {
        return;
      }
      if (hasAcceptedInputProjection(this.state.snapshot, commandId)) {
        this.settleCommand(commandId);
        return;
      }
      logger.warn("[v4-store] accepted input projection silent, trigger same-sub recovery", {
        commandId,
        topic: this.topic,
      });
      this.requestRecovery();
    }, ACCEPTED_INPUT_PROJECTION_GRACE_MS);
    this.acceptedInputProjectionTimers.set(commandId, timer);
  }

  private clearAcceptedInputProjectionWatch(commandId: string): void {
    const timer = this.acceptedInputProjectionTimers.get(commandId);
    if (timer !== undefined) clearTimeout(timer);
    this.acceptedInputProjectionTimers.delete(commandId);
  }

  /** The order was rejected/Deleted at local receipt overlay. */
  settleCommand(commandId: string): void {
    this.clearAcceptedInputProjectionWatch(commandId);
    const remaining = this.state.optimisticCommands.filter(
      (command) => command.commandId !== commandId,
    );
    if (remaining.length !== this.state.optimisticCommands.length) {
      this.setState({ optimisticCommands: remaining });
    }
  }

  // The service show appears commandId (pendingCommands / userInput.sourceCommandId The representative of the authority has taken over the exhibition, overlay The article goes back.
  private reconcileOptimistic(snapshot: ConversationSnapshot): void {
    if (this.state.optimisticCommands.length === 0) return;
    const acknowledged = new Set<string>(
      snapshot.pendingCommands.map((command) => command.commandId),
    );
    const inputProjectionIds = new Set<string>();
    for (const item of snapshot.queue.items) {
      inputProjectionIds.add(item.sourceCommandId);
    }
    for (const row of snapshot.rows.window) {
      if (row.kind === "userInput" && row.sourceCommandId) {
        acknowledged.add(row.sourceCommandId);
        if (row.origin === "realUser") inputProjectionIds.add(row.sourceCommandId);
      }
    }
    const remaining = this.state.optimisticCommands.filter((command) =>
      ACCEPTED_INPUT_COMMAND_TYPES.has(command.type)
        ? !inputProjectionIds.has(command.commandId)
        : !acknowledged.has(command.commandId),
    );
    if (remaining.length !== this.state.optimisticCommands.length) {
      this.setState({ optimisticCommands: remaining });
    }
  }

  private reconcileAcceptedInputProjection(snapshot: ConversationSnapshot): void {
    for (const commandId of this.acceptedInputProjectionTimers.keys()) {
      if (!hasAcceptedInputProjection(snapshot, commandId)) continue;
      this.clearAcceptedInputProjectionWatch(commandId);
      this.settleCommand(commandId);
    }
  }

  /** Memory Diagnosis: Current rows.window Number of lines; read only. */
  countProjectionRows(): number {
    return this.state.snapshot?.rows.window.length ?? 0;
  }

  /** Cancelled and terminated store (only SessionDataLayer to call). */
  async close(): Promise<void> {
    if (this.closed) return;
    liveProjectionStores.delete(this);
    const closeStartedAt = monotonicNow();
    logger.lifecycle.info("v4 conversation store close started", {
      event: "v4.conversation.store.close.started",
      generation: this.generation,
      module: "ui.v4.conversation_projection_store",
      status: "started",
      subscriptionId: this.state.subscriptionId,
      topic: this.topic,
    });
    this.closed = true;
    this.offAssemblyFault();
    this.offRuntimeRestart?.();
    this.offRuntimeLifecycle?.();
    this.clearRuntimeRecycleRetry();
    for (const timer of this.acceptedInputProjectionTimers.values()) clearTimeout(timer);
    this.acceptedInputProjectionTimers.clear();
    this.modelTransitionListeners.clear();
    this.discardRecovery();
    this.awaitingInitial = null;
    this.subscriptionHasAppliedBase = false;
    this.generation++;
    const { subscriptionId } = this.state;
    this.setState({ status: "closed", subscriptionId: null });
    if (subscriptionId) {
      try {
        await this.transport.unsubscribe(subscriptionId);
      } catch (error) {
        logger.lifecycle.warn("v4 conversation store close unsubscribe failed", {
          durationMs: roundedDuration(closeStartedAt, monotonicNow()),
          errorMessage: error instanceof Error ? error.message : String(error),
          event: "v4.conversation.store.close.unsubscribe_failed",
          module: "ui.v4.conversation_projection_store",
          status: "failed",
          subscriptionId,
          topic: this.topic,
        });
        logger.warn(`[v4-store] unsubscribe ${this.topic} The Failure (Inexpected): ${String(error)}`);
      }
    }
    logger.lifecycle.info("v4 conversation store close completed", {
      durationMs: roundedDuration(closeStartedAt, monotonicNow()),
      event: "v4.conversation.store.close.completed",
      module: "ui.v4.conversation_projection_store",
      status: "completed",
      topic: this.topic,
    });
  }
}
