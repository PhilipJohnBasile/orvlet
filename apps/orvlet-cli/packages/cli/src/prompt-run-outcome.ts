// How a headless run ends, as machine-readable fields scripts can branch on (specs/sdk-host-control.md,
// rows 1785 and 1894): the per-run caps, the terminal reason of a finished run and the result of a
// run that failed. Used by `orvlet exec` and the other headless prompt commands.
//
// The skill-scenario harness adds two caps to the same mechanism (`specs/skill-scenario-eval.md`):
// tool calls and wall time. A partial run writes `cap`, the exact cap that stopped it, because the
// closed terminal-reason set has no value for either; callers branch on `cap`, never on message text.
import {
  formatJson,
  terminalReasonOfError,
  terminalReasonOfEvents,
  type TerminalReason,
} from "@orvlet/core";
import { SessionEventType } from "@orvlet/contracts";
import type { RunContext } from "@orvlet/shared-types";
import { wantsEventStream, wantsJsonSummary } from "./prompt-output-format.js";

export type CapReason =
  | "max_turns"
  | "budget_exhausted"
  | "tool_call_cap"
  | "wall_time";

export interface RunCapsRequest {
  maxTurns?: number;
  maxCostUsd?: number;
  tokenBudget?: number;
  /** Tool calls this run may schedule before it stops (specs/skill-scenario-eval.md). */
  maxToolCalls?: number;
  /** Wall-clock milliseconds this run may take before it stops (same consumer). */
  wallTimeMs?: number;
}

/** The part of the bootstrap module the caps need. */
interface CapsModule {
  TurnMeter: new (
    caps: RunCapsRequest,
    onCap: (reason: CapReason) => void,
  ) => { observe(event: never): void };
  tokenBudgetReminder(tokens: number): string;
}

/** What the run reached, for the notice: `Stopped: the run's <value> was reached.` */
const CAP_REACHED: Record<CapReason, string> = {
  max_turns: "turn cap",
  budget_exhausted: "budget",
  tool_call_cap: "tool-call cap",
  wall_time: "wall-time cap",
};

/** What stopped the run, for the abort error: `Stopped by the run's <value>`. */
const CAP_STOPPED_BY: Record<CapReason, string> = {
  max_turns: "turn cap",
  budget_exhausted: "budget cap",
  tool_call_cap: "tool-call cap",
  wall_time: "wall-time cap",
};

const capNotice = (reason: CapReason) => `Stopped: the run's ${CAP_REACHED[reason]} was reached.\n`;

/**
 * The closed `TERMINAL_REASONS` set (`specs/sdk-host-control.md`) has no tool-call or wall-time
 * value: a tool-call cap is reported as the run's turn limit, exactly as the runtime's own
 * `error_max_tool_calls` already reports it, and a wall-time cap is a run interrupted before it
 * finished. `cap` next to it names the truth for callers that need it.
 */
const terminalReasonOfCap = (reason: CapReason): TerminalReason =>
  reason === "tool_call_cap" ? "max_turns" : reason === "wall_time" ? "interrupted" : reason;

const isToolScheduled = (event: unknown): boolean =>
  typeof event === "object" &&
  event !== null &&
  (event as { type?: unknown }).type === SessionEventType.ToolCallScheduled;

/** The per-run caps of one headless run: counts the run's events and stops it when a cap is reached. */
export class RunCaps {
  /** The cap that stopped the run, when one did. */
  reason: CapReason | undefined;
  /** Whether the turn has begun: a failure before it is a setup failure. */
  turnBegan = false;
  private meter: { observe(event: never): void } | undefined;
  private wallTimer: ReturnType<typeof setTimeout> | undefined;
  private toolCalls = 0;

  constructor(
    private readonly module: CapsModule | undefined,
    private readonly caps: RunCapsRequest | undefined,
  ) {}

  /** The budget reminder the model gets before its first request, or an empty string. */
  preamble(): string {
    return this.caps?.tokenBudget !== undefined && this.module ? `${this.module.tokenBudgetReminder(this.caps.tokenBudget)}\n\n` : "";
  }

  /** The turn is about to begin: starts counting; a reached cap aborts the run through `abort`. Returns the observer to attach. */
  start<E>(abort: (error: Error) => void, observe: (event: E) => void): (event: E) => void {
    this.turnBegan = true;
    if (!this.caps) return observe;
    const meter = this.module
      ? new this.module.TurnMeter(this.caps, (reason) => this.stopWith(reason, abort))
      : undefined;
    this.meter = meter;
    if (this.caps.wallTimeMs !== undefined && this.caps.wallTimeMs > 0) {
      this.wallTimer = setTimeout(() => this.stopWith("wall_time", abort), this.caps.wallTimeMs);
    }
    const maxToolCalls = this.caps.maxToolCalls;
    return (event: E) => {
      observe(event);
      meter?.observe(event as never);
      if (maxToolCalls === undefined || !isToolScheduled(event)) return;
      this.toolCalls += 1;
      if (this.toolCalls > maxToolCalls) this.stopWith("tool_call_cap", abort);
    };
  }

  /** Stops the wall-time timer once the run is over, so no cap can fire after it. */
  clear(): void {
    if (this.wallTimer !== undefined) {
      clearTimeout(this.wallTimer);
      this.wallTimer = undefined;
    }
  }

  private stopWith(reason: CapReason, abort: (error: Error) => void): void {
    if (this.reason) return;
    this.reason = reason;
    abort(new Error(`Stopped by the run's ${CAP_STOPPED_BY[reason]}`));
  }

  /**
   * A cap stopped the turn: the work done so far is kept, so the run ends with its reason and the
   * output says what was done. False when no cap stopped the run.
   */
  stopped(ctx: RunContext, options: Parameters<typeof wantsEventStream>[0], sessionId: string, traceId?: string): boolean {
    if (!this.reason) return false;
    this.clear();
    ctx.stderr.write(capNotice(this.reason));
    const result = {
      sessionId,
      ...(traceId ? { traceId } : {}),
      response: "",
      terminalReason: terminalReasonOfCap(this.reason),
      cap: this.reason,
      partial: true,
    };
    if (wantsEventStream(options)) ctx.stdout.write(`${JSON.stringify({ type: "result", ...result })}\n`);
    else if (wantsJsonSummary(options)) ctx.stdout.write(formatJson(result));
    return true;
  }

  /** Why a finished run ended: the cap, else the run's own events, else the output check. */
  terminalReason(ctx: RunContext, events: Parameters<typeof terminalReasonOfEvents>[0], response: string, check?: (response: string) => TerminalReason | undefined): TerminalReason {
    const fromCap = this.reason === undefined ? undefined : terminalReasonOfCap(this.reason);
    if (this.reason !== undefined) ctx.stderr.write(capNotice(this.reason));
    const fromEvents = terminalReasonOfEvents(events);
    return fromCap ?? (fromEvents === "completed" ? (check?.(response) ?? "completed") : fromEvents);
  }

  /** The machine-readable result of a run that failed; a failure before the turn began is a setup failure. */
  writeFailure(ctx: RunContext, options: Parameters<typeof wantsEventStream>[0], error: unknown, message: string, traceId?: string): void {
    if (!wantsEventStream(options) && !wantsJsonSummary(options)) return;
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    const failure = {
      type: "result",
      ...(traceId ? { traceId } : {}),
      error: { message },
      terminalReason: this.turnBegan ? terminalReasonOfError(cause instanceof Error ? cause : undefined) : "setup_failure",
    };
    ctx.stdout.write(wantsEventStream(options) ? `${JSON.stringify(failure)}\n` : formatJson(failure));
  }
}
