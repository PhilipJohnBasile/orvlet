// Model, effort and command options from Claude Code's own catalog (its control-channel initialize answer).
import type { ExternalAgentCommandInfo, ExternalAgentOption } from "@orvlet/contracts";
import { asRecord } from "./acp-wire.js";
import {
  EXTERNAL_AGENT_AUTO_COMPACT_MAX_TOKENS,
  EXTERNAL_AGENT_AUTO_COMPACT_MIN_TOKENS,
} from "@orvlet/shared/external-agents";

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export const EFFORT_LEVELS = new Set(["low", "medium", "high", "xhigh", "max"]);

export function validAutoCompactThreshold(value: string | undefined): value is string {
  if (!value || !/^\d+$/u.test(value)) return false;
  const threshold = Number(value);
  return Number.isSafeInteger(threshold) &&
    threshold >= EXTERNAL_AGENT_AUTO_COMPACT_MIN_TOKENS &&
    threshold <= EXTERNAL_AGENT_AUTO_COMPACT_MAX_TOKENS;
}

const contextBase = (value: string) => value.replace(/\[[^\]]*\]$/u, "");

/** The model Claude is started with: a chosen context variant (`sonnet[1m]`) of the chosen model, else the model. */
export function claudeEffectiveModel(selected: Record<string, string> | undefined): string | undefined {
  const model = selected?.model;
  const context = selected?.context;
  if (context && (!model || contextBase(context) === contextBase(model))) return context;
  return model;
}

/** The settings JSON Claude is started with for fast mode and thinking (only values the user chose). */
export function claudeSettingsFor(selected: Record<string, string> | undefined): string | undefined {
  const settings: Record<string, boolean> = {};
  if (selected?.fast === "on" || selected?.fast === "off") settings.fastMode = selected.fast === "on";
  if (selected?.thinking === "off") settings.alwaysThinkingEnabled = false;
  else if (selected?.thinking === "adaptive") settings.alwaysThinkingEnabled = true;
  return Object.keys(settings).length > 0 ? JSON.stringify(settings) : undefined;
}

/** The model, effort, fast mode, thinking and context options from Claude's own catalog (its control-channel `initialize` answer). */
export function claudeOptionsFrom(response: Record<string, unknown>, selected: Record<string, string> = {}) {
  const models = (Array.isArray(response.models) ? response.models : []).map(asRecord).filter((m) => text(m.value));
  const options: ExternalAgentOption[] = [];
  const isVariant = (value: string) => contextBase(value) !== value && models.some((m) => m.value === contextBase(value));
  const effectiveModel = claudeEffectiveModel(selected);
  const listed = models.find((m) => m.value === effectiveModel) ?? models.find((m) => m.value === selected.model);
  // A selected model the catalog does not list is a custom model id: it keeps its value and has no effort, fast, thinking or context control.
  const customModel = selected.model && selected.model !== "default" && !listed ? selected.model : undefined;
  const current = customModel ? undefined : (listed ?? models[0]);
  if (models.length > 0 && customModel) {
    options.push({
      id: "model", name: "Model", category: "model", currentValue: customModel, allowCustom: true,
      values: models.filter((m) => !isVariant(m.value as string)).map((m) => ({ id: m.value as string, name: text(m.displayName) ?? (m.value as string), ...(text(m.description) ? { description: text(m.description)! } : {}) })),
    });
  }
  if (models.length > 0 && current) {
    options.push({
      id: "model",
      name: "Model",
      category: "model",
      currentValue: isVariant(current.value as string) ? contextBase(current.value as string) : (current.value as string),
      values: models.filter((m) => !isVariant(m.value as string)).map((m) => ({ id: m.value as string, name: text(m.displayName) ?? (m.value as string), ...(text(m.description) ? { description: text(m.description)! } : {}) })),
      allowCustom: true,
    });
    // Effort is shown only when the selected model supports it, with only the levels it supports.
    const levels = Array.isArray(current.supportedEffortLevels) ? current.supportedEffortLevels.filter((l): l is string => typeof l === "string") : [];
    if (current.supportsEffort === true && levels.length > 0) {
      options.push({
        id: "effort",
        name: "Effort",
        category: "thought_level",
        currentValue: levels.includes(selected.effort ?? "") ? selected.effort! : levels.includes("medium") ? "medium" : levels[0]!,
        values: levels.map((l) => ({ id: l, name: l })),
      });
    }
    // Fast mode, thinking and context variants appear only when the selected model's catalog entry reports them.
    if (current.supportsFastMode === true) {
      const state = text(response.fast_mode_state);
      options.push({
        id: "fast", name: "Fast mode", category: "other",
        currentValue: selected.fast === "on" || selected.fast === "off" ? selected.fast : state === "on" ? "on" : "off",
        values: [{ id: "off", name: "Off" }, { id: "on", name: "On" }],
      });
    }
    if (current.supportsAdaptiveThinking === true || current.supportsThinkingOff === true) {
      const thinking = [{ id: "adaptive", name: "Adaptive" }, ...(current.supportsThinkingOff === true ? [{ id: "off", name: "Off" }] : [])];
      options.push({
        id: "thinking", name: "Thinking", category: "other",
        currentValue: thinking.some((t) => t.id === selected.thinking) ? selected.thinking! : "adaptive",
        values: thinking,
      });
    }
    const base = contextBase(current.value as string);
    const variants = models.filter((m) => m.value !== base && contextBase(m.value as string) === base);
    if (variants.length > 0) {
      const values = [base, ...variants.map((m) => m.value as string)].map((id) => ({ id, name: id === base ? "Standard" : id.slice(base.length + 1, -1) }));
      options.push({
        id: "context", name: "Context", category: "other",
        currentValue: values.some((v) => v.id === selected.context) ? selected.context! : base,
        values,
      });
    }
  }
  const commands: ExternalAgentCommandInfo[] = (Array.isArray(response.commands) ? response.commands : [])
    .map(asRecord)
    .filter((c) => text(c.name))
    .map((c) => ({ name: c.name as string, description: text(c.description) ?? "", ...(text(c.argumentHint) ? { inputHint: text(c.argumentHint)! } : {}) }));
  return { options, commands };
}

