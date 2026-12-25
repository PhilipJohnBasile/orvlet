// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Turn handles (ledger row 1763, specs/sdk-host-control.md): start a turn and get a handle that
// streams only that turn's events, steers it with more user input, interrupts it or waits for its
// result. One client runs the turns of several sessions at once; events are routed by session and
// turn id, and a second handle can join an active turn and receive its earlier items plus the live ones.
import { OrvletAcpError, type TerminalReason } from "./acp-error.js";
import type { SessionUpdate } from "./acp-client.js";
import type { RunSummary } from "./host-results.js";

/** What a finished turn reports. */
export interface TurnResult {
  sessionId: string;
  turnId?: string;
  /** The ACP stop reason (`end_turn`, `cancelled`, `max_turn_requests`, `max_tokens`). */
  stopReason: string;
  /** Why the run ended (the closed set of row 1785); `completed` for an agent that does not say. */
  status: TerminalReason;
  /** The final assistant text. */
  text: string;
  /** Every update of the turn, in order. */
  items: SessionUpdate[];
  usage?: RunSummary["usage"];
  timings?: RunSummary["timings"];
  partial?: boolean;
  costCap?: "unpriced";
  structuredOutput?: unknown;
  messageId?: string;
  /** Tool calls a hook deferred in this run; it waits for a person to decide (row 1828). */
  deferredToolCalls?: RunSummary["deferredToolCalls"];
}

/** What a handle needs from its client. */
export interface TurnControl {
  steer(sessionId: string, text: string, expectedTurnId: string): Promise<{ turnId: string }>;
  interrupt(sessionId: string): void;
}

/** The shared state of one running turn; handles are views of it. */
export class TurnRecord {
  readonly items: SessionUpdate[] = [];
  private id: string | undefined;
  private done = false;
  private failure: unknown;
  private result: TurnResult | undefined;
  private readonly wake = new Set<() => void>();
  private readonly idWaiters: Array<{ resolve(id: string): void; reject(error: unknown): void }> = [];
  private resolveCompletion!: (result: TurnResult) => void;
  private rejectCompletion!: (error: unknown) => void;
  readonly completion = new Promise<TurnResult>((resolve, reject) => {
    this.resolveCompletion = resolve;
    this.rejectCompletion = reject;
  });

  constructor(
    readonly sessionId: string,
    /** True for a turn of this session that already ended (its late updates are not this turn's). */
    private readonly isEndedTurn: (turnId: string) => boolean = () => false,
  ) {
    // A failed turn is reported by `result()`; do not also raise an unhandled rejection.
    this.completion.catch(() => undefined);
  }

  get turnId(): string | undefined {
    return this.id;
  }

  get settled(): boolean {
    return this.done;
  }

  /** Records an update of this session if it belongs to this turn. */
  accept(update: SessionUpdate): void {
    if (this.done) return;
    const stamped = (update._meta as { orvlet?: { turnId?: unknown } } | undefined)?.orvlet?.turnId;
    if (typeof stamped === "string") {
      if (stamped !== this.id && this.isEndedTurn(stamped)) return; // a late update of an ended turn
      if (this.id === undefined) this.learn(stamped);
      else if (stamped !== this.id) return; // a late update of an earlier turn
    }
    this.items.push(update);
    this.notify();
  }

  learn(turnId: string): void {
    if (this.id !== undefined) return;
    this.id = turnId;
    for (const waiter of this.idWaiters.splice(0)) waiter.resolve(turnId);
  }

  settle(result: TurnResult): void {
    if (this.done) return;
    this.done = true;
    this.result = result;
    if (result.turnId !== undefined) this.learn(result.turnId);
    for (const waiter of this.idWaiters.splice(0)) {
      if (this.id !== undefined) waiter.resolve(this.id);
      else waiter.reject(new OrvletAcpError(-32600, "The turn ended before it reported its id."));
    }
    this.resolveCompletion(result);
    this.notify();
  }

  fail(error: unknown): void {
    if (this.done) return;
    this.done = true;
    this.failure = error;
    for (const waiter of this.idWaiters.splice(0)) waiter.reject(error);
    this.rejectCompletion(error);
    this.notify();
  }

  started(): Promise<string> {
    if (this.id !== undefined) return Promise.resolve(this.id);
    if (this.done)
      return this.failure !== undefined
        ? Promise.reject(this.failure)
        : Promise.reject(new OrvletAcpError(-32600, "The turn ended before it reported its id."));
    return new Promise((resolve, reject) => this.idWaiters.push({ resolve, reject }));
  }

  /** Earlier items first, then live ones, until the turn ends. */
  async *stream(): AsyncGenerator<SessionUpdate> {
    let index = 0;
    for (;;) {
      while (index < this.items.length) yield this.items[index++]!;
      if (this.done) return;
      await new Promise<void>((resolve) => {
        const wake = () => {
          this.wake.delete(wake);
          resolve();
        };
        this.wake.add(wake);
      });
    }
  }

  private notify(): void {
    for (const wake of [...this.wake]) wake();
  }
}

/** A handle on one turn; `OrvletAcpClient.joinTurn` makes more of them for the same running turn. */
export class OrvletTurnHandle {
  constructor(
    private readonly record: TurnRecord,
    private readonly control: TurnControl,
  ) {}

  get sessionId(): string {
    return this.record.sessionId;
  }

  /** The turn id once the agent has reported it. */
  get turnId(): string | undefined {
    return this.record.turnId;
  }

  /** Resolves with the turn id once the agent has started the turn. */
  started(): Promise<string> {
    return this.record.started();
  }

  /** Only this turn's updates: the earlier ones first, then the live ones, until the turn ends. */
  events(): AsyncIterable<SessionUpdate> {
    return this.record.stream();
  }

  /** More user input for the running turn; the turn answers it with its own reply. */
  async steer(text: string): Promise<{ turnId: string }> {
    const turnId = await this.record.started();
    if (this.record.settled) throw new OrvletAcpError(-32600, "The turn has already ended.", { reason: "stale_turn" });
    return this.control.steer(this.record.sessionId, text, turnId);
  }

  /** Interrupts the turn; its result arrives with status `interrupted` and the work done so far. */
  interrupt(): void {
    if (!this.record.settled) this.control.interrupt(this.record.sessionId);
  }

  /** Waits for the turn: final text, items, status, timings and token usage. */
  result(): Promise<TurnResult> {
    return this.record.completion;
  }
}
