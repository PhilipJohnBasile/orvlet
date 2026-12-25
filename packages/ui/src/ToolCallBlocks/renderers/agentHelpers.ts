import { readMcpToolProgress } from "@/ToolCallBlocks/renderers/mcpProgress.js";
import type { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";
import { isSubagentColor } from "@/lib/subagentColors.js";

type AgentIntl = ReturnType<typeof useOrvletIntl>["intl"];
type AgentToolCall = ToolCallBlockRenderContext["toolCallNode"]["toolCall"];
const DEFAULT_AGENT_TYPE_LABEL = "general-purpose";

export function formatAgentMessage(intl: AgentIntl, id: string, fallback: string) {
  const message = intl.formatMessage({ id });
  // Once the agent tool block's language leaks through, SSR/statistical rendering will bring the inner i18n key up into the hit UI,
  // Not only would the test assertion fail, the real UI would also directly expose the implementation details. Here we uniformly return stable terms.
  return message === id ? fallback : message;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringField(
  value: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const candidate = value[key];
    if (typeof candidate !== "string") {
      continue;
    }

    const trimmed = candidate.trim();
    if (trimmed.length > 0) {
      return trimmed;
    }
  }

  return undefined;
}

function readTextFromUnknown(value: unknown): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }

  if (Array.isArray(value)) {
    const text = value
      .map((item) => readTextFromUnknown(item))
      .filter((item): item is string => typeof item === "string" && item.length > 0)
      .join("\n");
    return text || undefined;
  }

  if (!isPlainRecord(value)) {
    return undefined;
  }

  const text = readStringField(value, ["text"]);
  if (text) {
    return text;
  }

  return readTextFromUnknown(value.content);
}

function readStringFromNestedRecord(value: unknown, path: readonly string[]): string | undefined {
  let current: unknown = value;
  for (const key of path) {
    if (!isPlainRecord(current)) {
      return undefined;
    }
    current = current[key];
  }

  return typeof current === "string" && current.trim().length > 0 ? current.trim() : undefined;
}

function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(value);
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function readRecordFromUnknown(value: unknown): Record<string, unknown> | null {
  if (isPlainRecord(value)) {
    return value;
  }

  const text = readTextFromUnknown(value);
  return text ? parseJsonObject(text) : null;
}

function isImplementationToolTitle(title: string): boolean {
  const normalized = title
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  return normalized === "agent" || normalized === "task";
}

function readAgentNameFromRecord(value: Record<string, unknown> | null): string | undefined {
  return value
    ? readStringField(value, [
        "agentType",
        "agent_type",
        "subagentType",
        "subagent_type",
        "name",
        "nickname",
      ])
    : undefined;
}

function readAgentPrimaryDescription(value: Record<string, unknown> | null): string | undefined {
  return value ? readStringField(value, ["description", "summary", "message"]) : undefined;
}

export function getAgentKindLabel(
  toolCall: AgentToolCall,
  fallbackLabel: string,
  authoritativeAgentType?: string,
) {
  const outputRecord = readRecordFromUnknown(toolCall.output);
  const inputRecord = isPlainRecord(toolCall.input) ? toolCall.input : null;
  const rawRecord = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  const rawName =
    readStringFromNestedRecord(toolCall.raw, ["_meta", "orvlet", "agentType"]) ??
    readStringFromNestedRecord(toolCall.raw, ["_meta", "orvlet", "agent_type"]) ??
    readStringFromNestedRecord(toolCall.raw, ["_meta", "orvlet", "subagent_type"]);

  // The streamed input may be half-formed JSON and not yet readable for subagent_type; if it can't be read, clicking shows "Model missing fields"
  // falls back to general-purpose, which first misinforms, then jumps to the real type once inputPreviewComplete is clearly true
  // to confirm the field is genuinely ignored; the projected subagentRow type follows runtime authority, where results are given priority.
  const explicitName =
    (authoritativeAgentType?.trim() || undefined) ??
    readAgentNameFromRecord(outputRecord) ??
    readAgentNameFromRecord(inputRecord) ??
    rawName;
  if (explicitName) {
    return explicitName;
  }

  return rawRecord?.inputPreviewComplete === true ? fallbackLabel || DEFAULT_AGENT_TYPE_LABEL : "";
}

export function getAgentColor(toolCall: AgentToolCall) {
  const outputRecord = readRecordFromUnknown(toolCall.output);
  const inputRecord = isPlainRecord(toolCall.input) ? toolCall.input : null;
  const rawColor =
    readStringFromNestedRecord(toolCall.raw, ["_meta", "orvlet", "color"]) ??
    readStringFromNestedRecord(toolCall.raw, ["color"]) ??
    readAgentColorFromRecord(inputRecord) ??
    readAgentColorFromRecord(outputRecord);

  return rawColor && isSubagentColor(rawColor) ? rawColor : undefined;
}

function readAgentColorFromRecord(value: Record<string, unknown> | null): string | undefined {
  return value ? readStringField(value, ["color", "agentColor", "agent_color"]) : undefined;
}

export function readBackgroundAgentInfo(toolCall: AgentToolCall) {
  const raw = isPlainRecord(toolCall.raw) ? toolCall.raw : null;
  const meta = raw && isPlainRecord(raw._meta) ? raw._meta : null;
  const orvlet = meta && isPlainRecord(meta.orvlet) ? meta.orvlet : null;
  const orvletBackgroundAgent =
    orvlet && isPlainRecord(orvlet.backgroundAgent) ? orvlet.backgroundAgent : null;
  const taskNotification =
    orvlet && isPlainRecord(orvlet.taskNotification) ? orvlet.taskNotification : null;
  const backgroundAgent = orvletBackgroundAgent;
  const input = isPlainRecord(toolCall.input) ? toolCall.input : null;
  const outputText = readTextFromUnknown(toolCall.output);
  const outputFile =
    (taskNotification && readStringField(taskNotification, ["outputFile", "output_file"])) ??
    (backgroundAgent && readStringField(backgroundAgent, ["outputFile", "output_file"])) ??
    outputText?.match(/output_file:\s*([^\s]+)/i)?.[1];

  if (input?.run_in_background !== true && input?.runInBackground !== true && !outputFile) {
    return null;
  }

  return { outputFile };
}

export function getAgentActivityContent(toolCall: AgentToolCall) {
  const taskNotificationResult =
    readStringFromNestedRecord(toolCall.raw, ["_meta", "orvlet", "taskNotification", "result"]) ??
    readStringFromNestedRecord(toolCall.raw, ["_meta", "orvlet", "taskNotification", "summary"]);
  if (taskNotificationResult) {
    // the background Agent's output_file is the complete sidechain transcript,
    // the task-notification result is the user-readable completion summary. Prioritize showing the summary to avoid it being drowned out after opening the JSONL.
    return taskNotificationResult;
  }

  return toolCall.content?.trim();
}

export function getAgentPrimaryText(toolCall: AgentToolCall, fallbackLabel: string) {
  if (typeof toolCall.title === "string" && toolCall.title.trim().length > 0) {
    const title = toolCall.title.trim();
    if (!isImplementationToolTitle(title)) {
      return title;
    }
  }

  if (isPlainRecord(toolCall.input)) {
    const description = readStringField(toolCall.input, ["description"]);
    if (description) {
      return description;
    }

    const subagentType = readStringField(toolCall.input, ["subagent_type"]);
    if (subagentType) {
      return subagentType;
    }
  }

  const outputRecord = readRecordFromUnknown(toolCall.output);
  const outputDescription = readAgentPrimaryDescription(outputRecord);
  if (outputDescription) {
    return outputDescription;
  }

  const outputAgentName = readAgentNameFromRecord(outputRecord);
  if (outputAgentName) {
    return outputAgentName;
  }

  return fallbackLabel;
}

export function getAgentPrompt(toolCall: AgentToolCall) {
  if (isPlainRecord(toolCall.input)) {
    const prompt = readStringField(toolCall.input, ["prompt", "message", "description"]);
    if (prompt) {
      return prompt;
    }
  }

  if (typeof toolCall.input === "string" && toolCall.input.trim().length > 0) {
    return toolCall.input.trim();
  }

  return undefined;
}

/**
 * The waiting line an Agent launch carries while it queues for a free subagent slot under the
 * concurrent-subagent limit (specs/subagent-limits.md, "Waiting launches"); undefined otherwise.
 */
export function getAgentLaunchWaitingText(raw: unknown): string | undefined {
  const message = readMcpToolProgress(raw)?.message;
  return message?.startsWith("Waiting for a free subagent slot") ? message : undefined;
}

/**
 * The model a subagent launch runs on (ledger row 2505), read from the launch input/output or the
 * runtime `_meta.orvlet.model`; undefined when no source names one (never guessed).
 */
export function getAgentModelLabel(toolCall: AgentToolCall, authoritativeModel?: string): string | undefined {
  const outputRecord = readRecordFromUnknown(toolCall.output);
  const inputRecord = isPlainRecord(toolCall.input) ? toolCall.input : null;
  const fromMeta = readStringFromNestedRecord(toolCall.raw, ["_meta", "orvlet", "model"]);
  const fromRecord = (record: Record<string, unknown> | null) =>
    record ? readStringField(record, ["model", "modelId", "model_id"]) : undefined;
  return (authoritativeModel?.trim() || undefined) ?? fromMeta ?? fromRecord(outputRecord) ?? fromRecord(inputRecord);
}

export type AgentLaunchState = "working" | "waiting" | "done" | "failed";

/** The status-row state of a subagent launch: working, waiting (queued for a slot/memory), done or failed. */
export function getAgentLaunchState(input: {
  status: string | undefined;
  isRunning: boolean;
  isQueued: boolean;
}): AgentLaunchState {
  if (input.status === "failed") return "failed";
  if (input.isRunning) return input.isQueued ? "waiting" : "working";
  return "done";
}
