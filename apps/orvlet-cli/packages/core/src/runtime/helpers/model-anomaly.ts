import type { ModelAnomalyGuardConfig, ModelToolCall, ToolCallId } from "../deps.js";

interface RepeatedToolCallWarningState {
  anomalyWarningsInjected: number;
  repeatedToolCallSignature?: string;
  repeatedToolCallStreakCount: number;
}

interface RepeatedToolCallWarningObservation {
  observedCount: number;
  threshold: number;
  toolCallId: ToolCallId;
  toolName: string;
  warningInjected: boolean;
}

interface ToolCallBudgetWarningObservation {
  observedCount: number;
  threshold: number;
  warningInjected: boolean;
}

export function detectRepeatedToolCallWarnings(
  toolCalls: readonly ModelToolCall[],
  state: RepeatedToolCallWarningState,
  config: Partial<ModelAnomalyGuardConfig> | undefined,
): RepeatedToolCallWarningObservation[] {
  const threshold = config?.repeatedToolCallWarningThreshold ?? 3;
  const maxBudgetWarningsPerTurn = config?.maxBudgetWarningsPerTurn ?? 3;
  if (threshold <= 0) return [];

  const observations: RepeatedToolCallWarningObservation[] = [];

  for (const toolCall of toolCalls) {
    const signature = buildRepeatedToolCallSignature(toolCall.name, toolCall.input);
    if (state.repeatedToolCallSignature === signature) {
      state.repeatedToolCallStreakCount += 1;
    } else {
      state.repeatedToolCallSignature = signature;
      state.repeatedToolCallStreakCount = 1;
    }

    // Remind at the threshold and at every further multiple of it; the call itself always runs
    // (specs/local-model-agent-aids.md, "Repeated tool calls").
    if (state.repeatedToolCallStreakCount % threshold !== 0) {
      continue;
    }

    const warningInjected = state.anomalyWarningsInjected < maxBudgetWarningsPerTurn;
    if (warningInjected) {
      state.anomalyWarningsInjected += 1;
    }

    observations.push({
      observedCount: state.repeatedToolCallStreakCount,
      threshold,
      toolCallId: toolCall.id as ToolCallId,
      toolName: toolCall.name,
      warningInjected,
    });
  }

  return observations;
}

export function detectToolCallBudgetWarning(
  currentToolCallCount: number,
  newToolCallCount: number,
  state: RepeatedToolCallWarningState,
  config: Partial<ModelAnomalyGuardConfig> | undefined,
): ToolCallBudgetWarningObservation | undefined {
  const threshold = config?.toolCallWarningThreshold;
  if (threshold === undefined || threshold <= 0) {
    return undefined;
  }

  const previousToolCallCount = currentToolCallCount - newToolCallCount;
  if (previousToolCallCount >= threshold || currentToolCallCount < threshold) {
    return undefined;
  }

  const maxBudgetWarningsPerTurn = config?.maxBudgetWarningsPerTurn ?? 3;
  const warningInjected = state.anomalyWarningsInjected < maxBudgetWarningsPerTurn;
  if (warningInjected) {
    state.anomalyWarningsInjected += 1;
  }

  return {
    observedCount: currentToolCallCount,
    threshold,
    warningInjected,
  };
}

export interface RepeatedFailedToolCallBreakerState {
  repeatedFailedToolSignature?: string;
  repeatedFailedToolStreakCount?: number;
  repeatedFailedToolLastModelTurn?: number;
  repeatedToolFailureLimitReached?: boolean;
}

export interface RepeatedFailedToolCallObservation {
  kind: "warn" | "break";
  observedCount: number;
  threshold: number;
  toolCallId: ToolCallId;
  toolName: string;
}

export function detectRepeatedFailedToolCallBreaker(
  toolCalls: readonly ModelToolCall[],
  results: readonly { toolCallId: string; success: boolean }[],
  state: RepeatedFailedToolCallBreakerState,
  modelTurn?: number,
): RepeatedFailedToolCallObservation | undefined {
  const successById = new Map<string, boolean>();
  for (const result of results) {
    successById.set(String(result.toolCallId), result.success);
  }

  let latestObservation: RepeatedFailedToolCallObservation | undefined;
  // FM #79 (#3430): cap failure-streak increments to <= +1 per model turn so parallel tool-call
  // batches (4-10 calls in a single assistant response) never trip the 3-strike breaker on Turn 1.
  const countedSignaturesThisBatch = new Set<string>();
  for (const toolCall of toolCalls) {
    const succeeded = successById.get(String(toolCall.id));
    if (succeeded !== false) {
      state.repeatedFailedToolSignature = undefined;
      state.repeatedFailedToolStreakCount = 0;
      state.repeatedFailedToolLastModelTurn = undefined;
      countedSignaturesThisBatch.clear();
      continue;
    }

    const signature = buildFailedToolCallBreakerSignature(toolCall.name, toolCall.input);
    const alreadyCountedThisTurn =
      countedSignaturesThisBatch.has(signature) ||
      (modelTurn !== undefined &&
        state.repeatedFailedToolSignature === signature &&
        state.repeatedFailedToolLastModelTurn === modelTurn);
    if (alreadyCountedThisTurn) {
      continue;
    }
    countedSignaturesThisBatch.add(signature);

    if (state.repeatedFailedToolSignature === signature) {
      state.repeatedFailedToolStreakCount = (state.repeatedFailedToolStreakCount ?? 0) + 1;
    } else {
      state.repeatedFailedToolSignature = signature;
      state.repeatedFailedToolStreakCount = 1;
    }
    if (modelTurn !== undefined) {
      state.repeatedFailedToolLastModelTurn = modelTurn;
    }

    const count = state.repeatedFailedToolStreakCount;
    if (count === 2) {
      latestObservation = {
        kind: "warn",
        observedCount: count,
        threshold: 3,
        toolCallId: toolCall.id as ToolCallId,
        toolName: toolCall.name,
      };
    } else if (count >= 3) {
      latestObservation = {
        kind: "break",
        observedCount: count,
        threshold: 3,
        toolCallId: toolCall.id as ToolCallId,
        toolName: toolCall.name,
      };
    }
  }

  return latestObservation;
}

export function buildRepeatedFailedToolCallWarnReminderBody(
  toolName: string,
  observedCount: number,
): string {
  return [
    `The same ${toolName} call has failed ${observedCount} times in a row.`,
    "Do NOT repeat the exact same failing call again. Read the error message carefully, fix the path or arguments, try a different approach, or explain the blocker to the user.",
  ].join("\n");
}

export function buildRepeatedFailedToolCallBreakerReminderBody(
  toolName: string,
  observedCount: number,
): string {
  return [
    `The same ${toolName} call failed ${observedCount} times in a row, so tools have been disabled for this final step to prevent an infinite retry loop.`,
    "Explain clearly what failed, what you already found, and what exact path or clarification is needed from the user.",
  ].join("\n");
}

export function buildRepeatedToolCallReminderBody(
  toolName: string,
  observedCount: number,
): string {
  return [
    `You have called ${toolName} with the same input ${observedCount} times in a row.`,
    "Do not repeat the exact same tool call again unless the user explicitly asked you to retry it unchanged.",
    "Use the existing result to take a different next step, explain the blocker, or ask the user for guidance.",
  ].join("\n");
}

export function buildToolCallBudgetReminderBody(observedCount: number): string {
  return [
    `This turn has already made ${observedCount} tool calls.`,
    "Do not keep calling tools reflexively. Use the gathered results to choose a different next step, summarize the blocker, or ask the user for guidance if you are stuck.",
  ].join("\n");
}

/** Normalize failed Read calls by target path so tweaking offset/limit/detail still trips the 3-strike breaker. */
function buildFailedToolCallBreakerSignature(toolName: string, input: unknown): string {
  if (toolName === "Read" && typeof input === "object" && input !== null && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    const rawPath = typeof record.file_path === "string"
      ? record.file_path
      : typeof record.path === "string"
        ? record.path
        : "";
    const normalizedPath = rawPath.trim();
    if (normalizedPath) return `Read:path:${normalizedPath}`;
  }
  return buildRepeatedToolCallSignature(toolName, input);
}

function buildRepeatedToolCallSignature(toolName: string, input: unknown): string {
  return `${JSON.stringify(toolName)}:${stableJson(input)}`;
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableJson(item)).join(",")}]`;
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "undefined";
}
