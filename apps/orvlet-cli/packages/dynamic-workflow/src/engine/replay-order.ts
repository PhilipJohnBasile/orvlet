/**
 * Modified from upstream v3.14.3 (Apache-2.0; attribution in Orvlet NOTICE.md).
 *
 * The **settle-order gate** for replay (specs/dynamic-workflows.md, "Resume replay order").
 *
 * Site ordinals come from a counter at call arrival, so every journal call a branch makes after an
 * `await` is numbered in the order in which the fan-out finished, not in the order the script
 * issued it. That order is wall-clock and nothing in the node rows reproduces it: releasing cached
 * settlements in admission order makes a replayed `Promise.all` run its continuations in array order,
 * the first call after the join receives the ordinal the journal gave to "the branch that finished
 * first", and the run fails its own defensive check (`InputHashMismatch`) even though the script is
 * deterministic.
 *
 * So resume replays the **schedule**, not only the answers: this gate holds the first-life settle
 * order, and a cache hit waits at its release point until every entry before it was released.
 * Instances outside the order are released immediately; the gate only constrains what it has
 * evidence for, so it degrades to the old behavior for journals written before this rule and can
 * never block a run it knows nothing about.
 */

import { isArtifactPresetOp } from "../facade/registry.js";
import type { InstanceRef, JournalStorePort, NodeRecord, RunEvent } from "./types.js";
import { refToString } from "./types.js";

export class ReplaySettleOrder {
  /** Instance key → its position in the first-life settle order. */
  private readonly position: ReadonlyMap<string, number>;
  /** How far the order has been released (cursor into the order). */
  private cursor = 0;
  /** Releases that arrived and wait for their turn. */
  private readonly parked = new Map<string, () => void>();
  /** Releases whose turn came, queued for delivery in a microtask (FIFO, see {@link enqueue}). */
  private queue: Array<() => void> = [];
  private flushing = false;
  /** The gate opens for good when the run settles (see {@link open}). */
  private opened = false;

  constructor(private readonly order: readonly string[] = []) {
    const position = new Map<string, number>();
    order.forEach((key, index) => position.set(key, index));
    this.position = position;
  }

  static empty(): ReplaySettleOrder {
    return new ReplaySettleOrder([]);
  }

  /** The first-life settle order (diagnostics). */
  recorded(): readonly string[] {
    return this.order;
  }

  /**
   * Release one replay hit in order. Runs immediately when the instance is not in the order (a new
   * call, an old journal), when the gate is open, or when its position was already passed;
   * otherwise waits for its turn.
   */
  hold(instance: InstanceRef, release: () => void): void {
    const key = refToString(instance);
    const at = this.position.get(key);
    if (this.opened || at === undefined || at < this.cursor) {
      release();
      return;
    }
    this.parked.set(key, release);
    this.pump();
  }

  /**
   * Delivery always happens after the call that created the promise returned: a release is queued
   * and runs one microtask later.
   *
   * Without that step the order would be reversed: in `Promise.all` every branch issues its call in
   * the same synchronous slice, and the head's release would run synchronously inside its own
   * `ask()`, before its `await` is attached, so its continuation would run after one attached earlier
   * and released by this pump. The microtask lets every `await` attach first, so delivery order is
   * release order. This is not a clock: it is one deterministic step, and the queue is FIFO.
   */
  private enqueue(release: () => void): void {
    this.queue.push(release);
    if (this.flushing) return;
    this.flushing = true;
    queueMicrotask(() => this.flush());
  }

  /** Run the queued deliveries in FIFO order (an empty queue is a no-op, so repeats are safe). */
  private flush(): void {
    this.flushing = false;
    const batch = this.queue;
    this.queue = [];
    for (const release of batch) release();
  }

  /**
   * The run settled: open the gate for good and release everything still parked, in recorded order.
   *
   * Otherwise the script-side promises would never settle. In the harness the sandbox is closed right
   * away, but an in-process runner (such as `EvalWorkflowSnippet`) would hang. Releasing after
   * settlement is safe: the engine is already marked settled and every host path starts with
   * `isRunSettled()`.
   */
  open(): void {
    if (this.opened) return;
    this.opened = true;
    // Deliver what is already queued first, in order: settlement calls this before `run-settled`,
    // so these cache-hit events never land after the terminal event.
    this.flush();
    for (let i = this.cursor; i < this.order.length; i++) {
      const key = this.order[i];
      if (key === undefined) continue;
      const release = this.parked.get(key);
      if (release === undefined) continue;
      this.parked.delete(key);
      release();
    }
    this.cursor = this.order.length;
    // Keys outside the order are never parked, so this is empty in practice; drain it anyway so no
    // promise is left unsettled.
    const leftovers = [...this.parked.values()];
    this.parked.clear();
    for (const release of leftovers) release();
  }

  /** Advance the cursor as far as possible: release the head when it has arrived, then look at the next. */
  private pump(): void {
    while (this.cursor < this.order.length) {
      const key = this.order[this.cursor];
      if (key === undefined) break;
      const release = this.parked.get(key);
      if (release === undefined) break;
      this.parked.delete(key);
      this.cursor++;
      this.enqueue(release);
    }
  }
}

/**
 * Rebuild the first-life settle order from the run's own event log.
 *
 * The source is the events, not a new column: the settle order is already recorded event by event in
 * the journal, written together with the node rows, so no migration is needed and journals written
 * before this rule can be resumed at once.
 *
 * Only the **first** settlement of each instance counts: a replayed life emits cached events again in
 * the order this gate released them, so taking the first keeps the order stable across lives.
 *
 * Only terminal rows that resolve a promise on replay are kept: `report` is void and preset artifact
 * declarations are synchronous, so neither ever claims its turn and would block the cursor; rows still
 * `running` are executed live again and do not claim either.
 */
export function recoverSettleOrder(
  journal: JournalStorePort,
  runId: string,
  /** Node rows already read by the engine's resume branch (saves a second full read). */
  nodes: readonly NodeRecord[] = journal.listNodes(runId),
): ReplaySettleOrder {
  const claimable = new Set<string>();
  for (const node of nodes) {
    if (node.status !== "completed" && node.status !== "failed") continue;
    if (!claimsOnReplay(node)) continue;
    claimable.add(refToString(node));
  }
  if (claimable.size === 0) return ReplaySettleOrder.empty();

  const order: string[] = [];
  const seen = new Set<string>();
  for (const { event } of journal.listEvents(runId)) {
    const key = settledInstanceKey(event);
    if (key === undefined || seen.has(key) || !claimable.has(key)) continue;
    seen.add(key);
    order.push(key);
  }
  return new ReplaySettleOrder(order);
}

/** Settlement event → the instance it settled; undefined for other events. */
function settledInstanceKey(event: RunEvent): string | undefined {
  if (
    event.type === "node-settled" ||
    event.type === "artifact-published" ||
    event.type === "artifact-failed"
  ) {
    return refToString(event.instance);
  }
  return undefined;
}

/**
 * Whether this row resolves a promise the script can await on replay. Ask and world nodes do;
 * `report` does not (void); artifact rows depend on the member: content members are effects (async),
 * preset declarations are synchronous. A failed artifact row can only come from a content member.
 */
function claimsOnReplay(node: NodeRecord): boolean {
  if (node.kind === "report") return false;
  if (node.kind !== "artifact") return true;
  if (node.status === "failed") return true;
  const kind = (node.result as { kind?: unknown } | undefined)?.kind;
  return typeof kind === "string" && !isArtifactPresetOp(kind);
}

/**
 * Settle one replay hit through the order gate: run `settle` when its turn comes and resolve or
 * reject with its result. Used for promise paths (world nodes and content artifacts); ask releases are
 * callbacks already and use {@link ReplaySettleOrder.hold} directly.
 */
export function heldResolution<T>(
  hold: (instance: InstanceRef, release: () => void) => void,
  instance: InstanceRef,
  settle: () => T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    hold(instance, () => {
      try {
        resolve(settle());
      } catch (cause) {
        reject(cause);
      }
    });
  });
}
