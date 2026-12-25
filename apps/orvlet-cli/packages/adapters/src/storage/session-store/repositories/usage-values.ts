import type { SQLInputValue } from "node:sqlite";
import type { ToolUsageRecord } from "@orvlet/contracts";

const USAGE_RETENTION_DAYS = 30;
export const USAGE_RETENTION_MS = USAGE_RETENTION_DAYS * 24 * 60 * 60 * 1000;
// Tokens of requests recorded without a price (specs/model-cost-and-budgets.md).
/** How many top-level tasks the usage statistics list (specs/model-cost-and-budgets.md). */
/** Tasks listed for the range: the Top tasks list shows the first ten, the session explorer all of them. */
export const APP_USAGE_TOP_TASK_LIMIT = 200;
export const UNPRICED_TOKENS_SQL =
  "coalesce(sum(case when cost_usd is null then computed_total_tokens else 0 end), 0)";

export function costValue(value: number | undefined): number | null {
  return value !== undefined && Number.isFinite(value) && value >= 0 ? value : null;
}

export function toolUsageValues(input: ToolUsageRecord): SQLInputValue[] {
  return [
    input.id,
    input.sessionID,
    input.turnID ?? null,
    input.traceID ?? null,
    input.toolCallID,
    input.toolName,
    input.sideEffectScope ?? null,
    nullableBoolean(input.readOnly),
    nullableBoolean(input.destructive),
    input.approvalStatus ?? null,
    input.status,
    input.startedAt,
    input.firstOutputAt ?? null,
    input.completedAt ?? null,
    input.durationMs ?? null,
    input.timeToFirstOutputMs ?? null,
    input.exitCode ?? null,
    integer(input.outputBytes),
    integer(input.stdoutBytes),
    integer(input.stderrBytes),
    boolean(input.truncated),
    integer(input.retryCount),
    boolean(input.retryable),
    boolean(input.cancelledByUser),
    input.errorType ?? null,
    input.errorCode ?? null,
    input.errorMessage ?? null,
  ];
}

export function inputSideTokensFromNormalizedUsage(
  inputTokens: number | null | undefined,
  cacheCreationTokens: number | null | undefined,
  cacheReadTokens: number | null | undefined,
): number {
  const input = integer(inputTokens);
  if (input > 0) {
    return input;
  }
  return integer(cacheCreationTokens) + integer(cacheReadTokens);
}

export function inputSideTokensFromStoredUsage(row: {
  cacheCreationTokens: number;
  cacheReadTokens: number;
  computedTotalTokens: number;
  inputTokens: number;
  outputTokens: number;
  providerTotalTokens: number | null;
}): number {
  const input = integer(row.inputTokens);
  const cache = integer(row.cacheCreationTokens) + integer(row.cacheReadTokens);
  if (input <= 0) {
    return cache;
  }
  if (cache <= 0) {
    return input;
  }

  const output = integer(row.outputTokens);
  const total = integer(row.providerTotalTokens ?? row.computedTotalTokens);
  if (total > 0) {
    const totalInputDistance = Math.abs(total - (input + output));
    const noCacheInputDistance = Math.abs(total - (input + cache + output));
    if (noCacheInputDistance < totalInputDistance) {
      return input + cache;
    }
  }

  // AI SDK v6 Written by inputTokens It is already total input; in the history table cache The field is only breakdown.
  // task usage and compact The line can no longer be cache read/write Overlaped inputTokens to the top.
  return input;
}

export function taskUsageInputBaselineSource(querySource: string): string | undefined {
  if (
    querySource === "main_turn" ||
    querySource === "subagent" ||
    querySource === "workflow_child"
  ) {
    return querySource;
  }
  return undefined;
}

export function integer(value: number | null | undefined): number {
  // providerTotalTokens This type of old record field may be null; adapters Independence tsc First, it is necessary to complete the type of shrink.
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.trunc(value));
}

export function boolean(value: boolean | undefined): number {
  return value ? 1 : 0;
}

function nullableBoolean(value: boolean | undefined): number | null {
  return value === undefined ? null : boolean(value);
}
