// Cursor local runtime session options & parameter negotiation (row 3109; specs/cursor-local-agent-row3109.md).
// Handles ACP configOptions, legacy models/modes, Cursor parameterized model bracket syntax
// (`model[context=1m,effort=high,fast=false]`), and read-only mode clamping.
import type { ExternalAgentCommandInfo, ExternalAgentOption, ExternalAgentOptionValue } from "@orvlet/contracts";
import {
  formatCursorParameterizedModel,
  isCursorReadOnlyMode,
  parseCursorParameterizedModel,
} from "@orvlet/shared/cursor-local";
import {
  ACP_MODE_OPTION_ID,
  ACP_MODEL_OPTION_ID,
  availableCommandsOf,
  configOptionsOf,
  sessionOptionsAndLegacyIds,
} from "./acp-options-wire.js";
import { asRecord } from "./acp-wire.js";
import { ExternalAgentError } from "./errors.js";
import type { JsonRpcPeer } from "./json-rpc-peer.js";
import { NativeOptionsState } from "./native-options.js";

const REQUEST_TIMEOUT_MS = 120_000;

export const CURSOR_EFFORT_OPTION_ID = "reasoning_effort";
export const CURSOR_FAST_OPTION_ID = "fast_mode";
export const CURSOR_CONTEXT_OPTION_ID = "context_window";

interface SyntheticParamMeta {
  readonly optionId: string;
  readonly paramKey: string;
}

export interface ParsedCursorSessionOptions {
  readonly options: ExternalAgentOption[];
  readonly legacyIds: readonly string[];
  readonly syntheticParams: readonly SyntheticParamMeta[];
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringListOf(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const out: string[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.trim()) {
      if (!out.includes(item.trim())) out.push(item.trim());
    } else if (typeof item === "object" && item !== null) {
      const rec = asRecord(item);
      const id = stringOf(rec.value) ?? stringOf(rec.id) ?? stringOf(rec.name);
      if (id && !out.includes(id)) out.push(id);
    }
  }
  return out;
}

function capitalizeLabel(value: string): string {
  const clean = value.replace(/[_-]+/gu, " ").trim();
  if (!clean) return value;
  return clean.charAt(0).toUpperCase() + clean.slice(1);
}

function findRawModelRecord(result: unknown, currentBaseModel: string): Record<string, unknown> | undefined {
  const models = asRecord(asRecord(result).models);
  const available = Array.isArray(models.availableModels) ? models.availableModels : [];
  for (const entry of available) {
    const rec = asRecord(entry);
    const rawId = stringOf(rec.modelId) ?? stringOf(rec.id) ?? stringOf(rec.value);
    if (!rawId) continue;
    if (parseCursorParameterizedModel(rawId).baseModel === currentBaseModel) return rec;
  }
  return undefined;
}

function collectBracketParamValues(values: readonly ExternalAgentOptionValue[], key: string): string[] {
  const found: string[] = [];
  for (const item of values) {
    const parsed = parseCursorParameterizedModel(item.id);
    const val = parsed.parameters[key];
    if (val && !found.includes(val)) found.push(val);
  }
  return found;
}

/**
 * Extracts Cursor session options from a `session/new` or `session/load` result.
 * Preserves all native `configOptions` and legacy `models`/`modes`, and synthesizes
 * model parameter controls (reasoning effort, fast mode, context window) when the agent
 * exposes them via Cursor bracket model syntax or per-model metadata without separate configOptions.
 */
export function cursorOptionsFrom(
  result: unknown,
  input?: { executionRole?: "text-only" | "read-only" },
): ParsedCursorSessionOptions {
  const { options: baseOptions, legacyIds } = sessionOptionsAndLegacyIds(result);
  const options = baseOptions.map((option) => ({ ...option, values: [...option.values] }));
  const syntheticParams: SyntheticParamMeta[] = [];

  const modelOption = options.find((opt) => opt.category === "model");
  if (modelOption) {
    const parsedCurrent = parseCursorParameterizedModel(modelOption.currentValue);
    const rawModel = findRawModelRecord(result, parsedCurrent.baseModel);
    const rawParams = asRecord(rawModel?.parameters);

    const hasThoughtOption = options.some(
      (opt) => opt.category === "thought_level" || opt.id === CURSOR_EFFORT_OPTION_ID || opt.id === "effort",
    );
    const effortValues = [
      ...stringListOf(rawModel?.supportedReasoningEfforts),
      ...stringListOf(rawModel?.reasoningEfforts),
      ...stringListOf(rawModel?.thinkingLevels),
      ...stringListOf(rawParams.effort),
      ...collectBracketParamValues(modelOption.values, "effort"),
    ].filter((val, idx, arr) => arr.indexOf(val) === idx);
    const currentEffort = parsedCurrent.parameters.effort ?? parsedCurrent.parameters.thinking;
    if (currentEffort && !effortValues.includes(currentEffort)) effortValues.unshift(currentEffort);

    if (!hasThoughtOption && effortValues.length > 0) {
      options.push({
        id: CURSOR_EFFORT_OPTION_ID,
        name: "Reasoning",
        category: "thought_level",
        currentValue: currentEffort ?? effortValues[0]!,
        values: effortValues.map((val) => ({ id: val, name: capitalizeLabel(val) })),
      });
      syntheticParams.push({ optionId: CURSOR_EFFORT_OPTION_ID, paramKey: "effort" });
    }

    const hasFastOption = options.some((opt) => opt.id === CURSOR_FAST_OPTION_ID || opt.id === "fast");
    const fastValues = [
      ...stringListOf(rawParams.fast),
      ...collectBracketParamValues(modelOption.values, "fast"),
    ];
    if (rawModel?.supportsFastMode === true || parsedCurrent.parameters.fast !== undefined) {
      for (const val of ["false", "true"]) {
        if (!fastValues.includes(val)) fastValues.push(val);
      }
    }
    if (!hasFastOption && fastValues.length > 0) {
      options.push({
        id: CURSOR_FAST_OPTION_ID,
        name: "Fast mode",
        category: "other",
        currentValue: parsedCurrent.parameters.fast ?? fastValues[0]!,
        values: fastValues.map((val) => ({
          id: val,
          name: val === "true" ? "On" : val === "false" ? "Off" : capitalizeLabel(val),
        })),
      });
      syntheticParams.push({ optionId: CURSOR_FAST_OPTION_ID, paramKey: "fast" });
    }

    const hasContextOption = options.some((opt) => opt.id === CURSOR_CONTEXT_OPTION_ID || opt.id === "context");
    const contextValues = [
      ...stringListOf(rawModel?.contextSizes),
      ...stringListOf(rawParams.context),
      ...collectBracketParamValues(modelOption.values, "context"),
    ].filter((val, idx, arr) => arr.indexOf(val) === idx);
    if (parsedCurrent.parameters.context && !contextValues.includes(parsedCurrent.parameters.context)) {
      contextValues.unshift(parsedCurrent.parameters.context);
    }
    if (!hasContextOption && contextValues.length > 0) {
      options.push({
        id: CURSOR_CONTEXT_OPTION_ID,
        name: "Context",
        category: "other",
        currentValue: parsedCurrent.parameters.context ?? contextValues[0]!,
        values: contextValues.map((val) => ({ id: val, name: val.toUpperCase() })),
      });
      syntheticParams.push({ optionId: CURSOR_CONTEXT_OPTION_ID, paramKey: "context" });
    }
  }

  return {
    options: clampReadOnlyModeOption(options, input?.executionRole),
    legacyIds,
    syntheticParams,
  };
}

function clampReadOnlyModeOption(
  options: readonly ExternalAgentOption[],
  executionRole?: "text-only" | "read-only",
): ExternalAgentOption[] {
  if (executionRole !== "read-only") return [...options];
  return options.map((option) => {
    if (option.category !== "mode") return option;
    const readOnlyValues = option.values.filter((value) => isCursorReadOnlyMode(value.id));
    if (readOnlyValues.length === 0) return option;
    return {
      ...option,
      values: readOnlyValues,
      allowCustom: false,
    };
  });
}

/** Returns the preferred advertised read-only mode id (`ask` > `plan` > any other read-only mode). */
export function pickCursorReadOnlyModeValue(options: readonly ExternalAgentOption[]): { optionId: string; value: string } | undefined {
  const modeOption = options.find((opt) => opt.category === "mode");
  if (!modeOption) return undefined;
  const preferredOrder = ["ask", "plan", "read-only", "readonly"];
  for (const preferred of preferredOrder) {
    const match = modeOption.values.find((candidate) => candidate.id.trim().toLowerCase() === preferred);
    if (match) return { optionId: modeOption.id, value: match.id };
  }
  const fallback = modeOption.values.find((candidate) => isCursorReadOnlyMode(candidate.id));
  return fallback ? { optionId: modeOption.id, value: fallback.id } : undefined;
}

/**
 * Stateful session option controller for one Cursor local runtime session.
 * Bridges `NativeOptionsState` with ACP `session/set_config_option`, legacy `session/set_model` /
 * `session/set_mode`, and Cursor bracket model parameter overrides.
 */
export class CursorOptionController {
  readonly optionState = new NativeOptionsState();
  private legacyIds = new Set<string>();
  private syntheticParams = new Map<string, string>();
  private commands: ExternalAgentCommandInfo[] = [];

  constructor(
    private readonly title: string,
    private readonly executionRole?: "text-only" | "read-only",
  ) {}

  replaceFromSessionResult(result: unknown): void {
    const parsed = cursorOptionsFrom(result, {
      ...(this.executionRole ? { executionRole: this.executionRole } : {}),
    });
    this.legacyIds = new Set(parsed.legacyIds);
    this.syntheticParams = new Map(parsed.syntheticParams.map((entry) => [entry.optionId, entry.paramKey]));
    this.optionState.replace(parsed.options, this.commands);
  }

  reset(): void {
    this.legacyIds = new Set();
    this.syntheticParams = new Map();
    this.commands = [];
    this.optionState.replace([], []);
  }

  onUpdate(update: Record<string, unknown>): boolean {
    switch (update.sessionUpdate) {
      case "config_option_update": {
        if (!Array.isArray(update.configOptions)) return true;
        const incoming = configOptionsOf(update.configOptions);
        const current = this.optionState.snapshot().options;
        const preserved = current.filter(
          (option) =>
            (this.legacyIds.has(option.id) || this.syntheticParams.has(option.id)) &&
            !incoming.some((next) => next.id === option.id || (option.category !== "other" && next.category === option.category)),
        );
        this.optionState.replace(
          clampReadOnlyModeOption([...incoming, ...preserved], this.executionRole),
          this.commands,
        );
        return true;
      }
      case "current_mode_update": {
        const mode = typeof update.currentModeId === "string" ? update.currentModeId : undefined;
        if (mode) {
          const next = this.optionState.snapshot().options.map((option) =>
            option.category === "mode" ? { ...option, currentValue: mode } : option,
          );
          this.optionState.replace(clampReadOnlyModeOption(next, this.executionRole), this.commands);
        }
        return false;
      }
      case "available_commands_update": {
        this.commands = availableCommandsOf(update);
        this.optionState.replace(this.optionState.snapshot().options, this.commands);
        return true;
      }
      default:
        return false;
    }
  }

  async setOption(peer: JsonRpcPeer, sessionId: string, optionId: string, value: string): Promise<void> {
    const options = this.optionState.snapshot().options;
    const option = options.find((candidate) => candidate.id === optionId);
    if (!option) {
      throw new ExternalAgentError("protocol", `${this.title} offers no option named ${optionId}.`);
    }
    if (this.executionRole === "read-only" && option.category === "mode" && !isCursorReadOnlyMode(value)) {
      throw new ExternalAgentError("protocol", "Read-only Cursor sessions cannot switch to a write-capable mode.");
    }
    if (!option.allowCustom && !option.values.some((candidate) => candidate.id === value)) {
      throw new ExternalAgentError(
        "protocol",
        `${this.title} does not offer the value ${value} for ${option.name}.`,
      );
    }

    const syntheticKey = this.syntheticParams.get(optionId);
    if (syntheticKey) {
      const modelOption = options.find((candidate) => candidate.category === "model");
      if (!modelOption) {
        throw new ExternalAgentError("protocol", `${this.title} has no active model option to parameterize.`);
      }
      const parsed = parseCursorParameterizedModel(modelOption.currentValue);
      const nextModelValue = formatCursorParameterizedModel(parsed.baseModel, {
        ...parsed.parameters,
        [syntheticKey]: value,
      });
      await this.sendRawOption(peer, sessionId, modelOption.id, nextModelValue);
      const updated = this.optionState.snapshot().options.map((candidate) => {
        if (candidate.id === modelOption.id) return { ...candidate, currentValue: nextModelValue };
        if (candidate.id === optionId) return { ...candidate, currentValue: value };
        return candidate;
      });
      this.optionState.replace(clampReadOnlyModeOption(updated, this.executionRole), this.commands);
      return;
    }

    await this.sendRawOption(peer, sessionId, optionId, value);
    // If the user explicitly changed the model (possibly with bracket parameters), sync synthetic controls too.
    const nextOptions = this.optionState.snapshot().options.map((candidate) => {
      if (candidate.id === optionId) return { ...candidate, currentValue: value };
      if (option.category === "model") {
        const paramKey = this.syntheticParams.get(candidate.id);
        if (paramKey) {
          const parsed = parseCursorParameterizedModel(value);
          const paramValue = parsed.parameters[paramKey];
          if (paramValue) return { ...candidate, currentValue: paramValue };
        }
      }
      return candidate;
    });
    this.optionState.replace(clampReadOnlyModeOption(nextOptions, this.executionRole), this.commands);
  }

  private async sendRawOption(peer: JsonRpcPeer, sessionId: string, optionId: string, value: string): Promise<void> {
    if (optionId === ACP_MODEL_OPTION_ID && this.legacyIds.has(optionId)) {
      await peer.request("session/set_model", { sessionId, modelId: value }, { timeoutMs: REQUEST_TIMEOUT_MS });
      return;
    }
    if (optionId === ACP_MODE_OPTION_ID && this.legacyIds.has(optionId)) {
      await peer.request("session/set_mode", { sessionId, modeId: value }, { timeoutMs: REQUEST_TIMEOUT_MS });
      return;
    }
    const result = await peer.request(
      "session/set_config_option",
      { sessionId, configId: optionId, value },
      { timeoutMs: REQUEST_TIMEOUT_MS },
    );
    const rawOptions = asRecord(result).configOptions;
    if (Array.isArray(rawOptions)) {
      const returned = configOptionsOf(rawOptions);
      const current = this.optionState.snapshot().options;
      const preserved = current.filter(
        (candidate) =>
          (this.legacyIds.has(candidate.id) || this.syntheticParams.has(candidate.id)) &&
          !returned.some((next) => next.id === candidate.id || (candidate.category !== "other" && next.category === candidate.category)),
      );
      this.optionState.replace(
        clampReadOnlyModeOption([...returned, ...preserved], this.executionRole),
        this.commands,
      );
    }
  }
}
