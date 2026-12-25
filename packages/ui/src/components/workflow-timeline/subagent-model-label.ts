import { thoughtLevelLabelId } from "@/chat-input-toolbar/thoughtLevelOptions.js";
import { parseModelPickerValue } from "@/lib/orvletSessionProjection.js";
import { formatProviderModelLabel } from "@/v4/composer/modelTriggerDisplay.js";

/**
 * The sub-agent model **string**: at runtime it is the standard line
 * `providerId/modelId[$reasoningLevel]` — it is meant for the machine to fill back, not for people to read;
 * providerId is a UUID, so the first thing the user sees on screen is a sixteen-character blob.
 *
 * Three places (confirm dialog, run card, detail side panel) share this pure function: the naming rule directly mirrors the model menu's
 * (`formatProviderModelLabel`: built-in families show only the model name, custom providers show "name/model");
 * reasoning level reuses the thinking controls' dictionary. The standard string itself only lives in tooltips and R.
 *
 * Pure function + injected formatMessage / providerName: the same discipline as timeline-summary; this module does not touch the store.
 */
type FormatMessage = (
  descriptor: { id: string },
  values?: Record<string, string | number>,
) => string;

export interface WorkflowSubagentModelLabel {
  /** The model name on screen; **never contains providerId**. */
  name: string;
  /** Localized reasoning-level word; used when the standard string `$level` is absent. */
  level?: string;
  /** The raw text (trimmed; used only to fill the tooltip). */
  canonical: string;
}

export interface WorkflowSubagentModelDeps {
  formatMessage: FormatMessage;
  /**
   * providerId → modelId from the session model list, returned bare when the provider disappears (or is not found) —
   * this is **intentional**: the name is unknown, and providerId is never exposed.
   */
  providerName?: (providerId: string) => string | undefined;
}

/** Fallback name when the structure cannot be parsed: strip `providerId/` and `$level`; the rest is human-readable. */
function fallbackName(canonical: string): string {
  const separatorIndex = canonical.indexOf("/");
  const rest = separatorIndex > 0 ? canonical.slice(separatorIndex + 1) : canonical;
  const levelIndex = rest.indexOf("$");
  const name = levelIndex > 0 ? rest.slice(0, levelIndex) : rest;
  return name.length > 0 ? name : canonical;
}

/**
 * Canonical model string -> display label. If parsing fails, falls back gracefully rather than displaying raw canonical strings.
 */
export function describeWorkflowSubagentModel(
  canonical: string,
  deps: WorkflowSubagentModelDeps,
): WorkflowSubagentModelLabel {
  const trimmed = canonical.trim();
  let parsed: ReturnType<typeof parseModelPickerValue> | undefined;
  try {
    parsed = parseModelPickerValue(trimmed);
  } catch {
    parsed = undefined;
  }
  if (parsed === undefined) {
    return { canonical: trimmed, name: fallbackName(trimmed) };
  }

  // When providerName is not found, providerId is returned (see orvletSessionSettingsToConfigOptions).
  // Discard unresolved provider names that just echo the raw providerId.
  const resolvedName = deps.providerName?.(parsed.providerId)?.trim();
  const providerName =
    resolvedName === undefined || resolvedName === parsed.providerId ? undefined : resolvedName;
  const name = formatProviderModelLabel(providerName, parsed.modelId);

  const rawLevel = parsed.options?.reasoningLevel;
  if (rawLevel === undefined) {
    return { canonical: trimmed, name };
  }
  // Map reasoning level to localized label, or fallback to raw string if unknown.
  const labelId = thoughtLevelLabelId(rawLevel);
  return {
    canonical: trimmed,
    level: labelId === undefined ? rawLevel : deps.formatMessage({ id: labelId }),
    name,
  };
}

/** Formatted string with model name and optional reasoning level. */
export function workflowSubagentModelText(
  formatMessage: FormatMessage,
  label: WorkflowSubagentModelLabel,
): string {
  return label.level === undefined
    ? label.name
    : formatMessage(
        { id: "chat.toolCall.workflow.subagentModel.withLevel" },
        { level: label.level, model: label.name },
      );
}

/**
 * Shared tooltip displaying model information, reasoning level, and canonical identifier.
 */
export function workflowSubagentModelTooltip(
  formatMessage: FormatMessage,
  label: WorkflowSubagentModelLabel,
): string {
  const explained = formatMessage(
    { id: "chat.toolCall.workflow.subagentModel.tooltip" },
    { model: workflowSubagentModelText(formatMessage, label) },
  );
  return `${explained}\n${label.canonical}`;
}

/**
 * Card and side pane label consisting of display name and explanatory tooltip.
 * Returns undefined when run model is not specified (inherits session model).
 */
export function workflowSubagentModelCardLabel(
  canonical: string | undefined,
  deps: WorkflowSubagentModelDeps,
): { name: string; title: string } | undefined {
  if (canonical === undefined) {
    return undefined;
  }
  const label = describeWorkflowSubagentModel(canonical, deps);
  return { name: label.name, title: workflowSubagentModelTooltip(deps.formatMessage, label) };
}
