// What one prompt used, and the per-run caps that stop it (specs/sdk-host-control.md, "Row 1894").
// Fed by the session's runtime events; counts only the session's own main turns (not subagents).
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { isMainTurnModelEvent } from "./session-updates.js";
import { asRecord } from "./tool-presentation.js";

export interface TurnCaps {
  /** Model requests of the run. */
  maxTurns?: number;
  /** Priced cost of the run in US dollars; applies only where the model has a price. */
  maxCostUsd?: number;
  /** Input plus output tokens of the run. */
  tokenBudget?: number;
}

export type CapReason = "max_turns" | "budget_exhausted";

export interface TurnUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  modelRequests: number;
  toolCalls: number;
  /** Sum of the priced requests; absent when no request had a price. */
  costUsd?: number;
}

export class TurnMeter {
  private modelRequests = 0;
  private toolCalls = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private costUsd = 0;
  private pricedRequests = 0;
  private unpricedRequests = 0;
  private capReason: CapReason | undefined;
  readonly startedAt = Date.now();

  constructor(
    readonly caps: TurnCaps,
    private readonly onCap: (reason: CapReason) => void,
  ) {}

  get stoppedBy(): CapReason | undefined {
    return this.capReason;
  }

  /** `unpriced` when a cost cap was given but no request of the run had a price. */
  get costCap(): "unpriced" | undefined {
    return this.caps.maxCostUsd !== undefined && this.pricedRequests === 0 && this.unpricedRequests > 0
      ? "unpriced"
      : undefined;
  }

  usage(): TurnUsage {
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      totalTokens: this.inputTokens + this.outputTokens,
      modelRequests: this.modelRequests,
      toolCalls: this.toolCalls,
      ...(this.pricedRequests > 0 ? { costUsd: this.costUsd } : {}),
    };
  }

  observe(event: SessionEvent): void {
    const payload = asRecord(event.payload);
    switch (event.type) {
      case SessionEventType.ModelRequest:
        if (!isMainTurnModelEvent(payload)) return;
        this.modelRequests += 1;
        // A request the cap does not allow: stop it before it produces anything.
        if (this.caps.maxTurns !== undefined && this.modelRequests > this.caps.maxTurns) this.stop("max_turns");
        return;
      case SessionEventType.ToolCallScheduled:
        this.toolCalls += 1;
        return;
      case SessionEventType.ModelComplete:
        if (isMainTurnModelEvent(payload)) this.onModelComplete(payload);
        return;
      default:
        return;
    }
  }

  private onModelComplete(payload: Record<string, unknown>): void {
    const usage = asRecord(payload.usage);
    this.inputTokens += finite(usage.inputTokens);
    this.outputTokens += finite(usage.outputTokens);
    const cost = asRecord(payload.cost);
    if (typeof cost.costUsd === "number" && Number.isFinite(cost.costUsd)) {
      this.costUsd += cost.costUsd;
      this.pricedRequests += 1;
    } else this.unpricedRequests += 1;
    // A cap only stops a run that would go on: a final answer is the run's normal end.
    const continues = typeof payload.toolCallCount !== "number" || payload.toolCallCount > 0;
    if (!continues) return;
    const { maxTurns, maxCostUsd, tokenBudget } = this.caps;
    if (maxTurns !== undefined && this.modelRequests >= maxTurns) return this.stop("max_turns");
    if (tokenBudget !== undefined && this.inputTokens + this.outputTokens >= tokenBudget)
      return this.stop("budget_exhausted");
    if (maxCostUsd !== undefined && this.pricedRequests > 0 && this.costUsd >= maxCostUsd)
      this.stop("budget_exhausted");
  }

  private stop(reason: CapReason): void {
    if (this.capReason) return;
    this.capReason = reason;
    this.onCap(reason);
  }
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The pacing note the model gets once before the first request of a token-budgeted run. */
export function tokenBudgetReminder(tokenBudget: number): string {
  return (
    `<system-reminder>This run has a budget of ${tokenBudget} tokens (input plus output across all model requests). ` +
    "Pace your work to fit: prefer the most direct steps, avoid reading more than you need, and finish with a short " +
    "answer before the budget is spent. The run is stopped when the budget is reached.</system-reminder>"
  );
}
