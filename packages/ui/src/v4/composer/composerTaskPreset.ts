// Row 2927 (specs/task-knob-tuning.md): classify a composer draft the same way the adapter classifies
// the request, and describe each changed knob with the measurement the search saved.
import { classifyTask, hasVisionPerceptionCue, type TaskKind, type TaskKnobEffect, type TaskPreset } from "@orvlet/shared/task-tuning";

const CODE_TOOLS = ["Edit", "Write", "MultiEdit", "apply_patch", "Bash", "Shell", "notebook"];
const OTHER_TOOLS = ["Read", "Grep", "WebSearch"];
const IMAGE_FILE = /\.(png|jpe?g|webp|gif|bmp|tiff?)$/iu;

export const TASK_PRESET_NAME: Record<TaskKind, string> = {
  coding: "Coding preset",
  chat: "Chat preset",
  reasoning: "Reasoning preset",
  tools: "Tool use preset",
  longDocuments: "Long documents preset",
  "vision-perception": "Vision / OCR preset",
};

const KNOB_LABEL: Record<string, string> = {
  temperature: "temperature",
  topP: "top-p",
  topK: "top-k",
  minP: "min-p",
  repetitionPenalty: "repetition penalty",
  presencePenalty: "presence penalty",
  maxTokens: "max output tokens",
  maxImageTokens: "max image tokens",
  thinking: "reasoning",
  thinkingBudget: "reasoning budget",
  contextLength: "context length",
  kvPrecision: "KV precision",
  kvSizeTokens: "KV-cache size",
  promptCacheRetention: "prompt-cache retention",
  draftDepth: "draft depth",
  draftWidth: "draft tree width",
};

export function composerTaskKind(input: {
  mode?: string;
  text: string;
  attachmentBytes: number;
  attachmentNames?: readonly string[];
  hasImages?: boolean;
  reasoningLevel?: string;
  withheldTools?: readonly string[];
}): TaskKind {
  const withheld = new Set((input.withheldTools ?? []).map((name) => name.toLowerCase()));
  const offered = (name: string) => !withheld.has(name.toLowerCase());
  const codeFile = (input.attachmentNames ?? []).some((name) => /\.(c|cc|cpp|cs|go|java|js|jsx|kt|md|php|py|rb|rs|swift|ts|tsx)$/iu.test(name));
  const hasImages = input.hasImages === true || (input.attachmentNames ?? []).some((name) => IMAGE_FILE.test(name));
  const level = input.reasoningLevel?.trim().toLowerCase() ?? "";
  return classifyTask({
    agentMode: input.mode !== "chat",
    codeToolsOrFiles: CODE_TOOLS.some(offered) || codeFile,
    toolsOffered: [...CODE_TOOLS, ...OTHER_TOOLS].some(offered),
    promptTokens: Math.round(input.text.length / 4),
    attachmentTokens: Math.round(input.attachmentBytes / 4),
    thinkingOn: level.length > 0 && level !== "none" && level !== "off" && level !== "disabled" && level !== "default",
    hasImages,
    visionPerceptionCue: hasVisionPerceptionCue(input.text, hasImages),
  });
}

export function formatKnobValue(value: unknown): string {
  if (typeof value === "boolean") return value ? "on" : "off";
  return String(value);
}

export function formatKnobEffect(effect: TaskKnobEffect): string {
  const score = `suite ${Math.round(effect.passRate * 100)}%, ${effect.tokensPerSecond.toFixed(1)} tok/s`;
  return effect.measurement === "combined" ? `combined ${score}` : score;
}

export interface ComposerTaskKnobView {
  knob: string;
  label: string;
  valueText: string;
  effectText: string;
}

export interface ComposerTaskPresetView {
  presetName: string;
  task: TaskKind;
  usingDefaults: boolean;
  knobs: readonly ComposerTaskKnobView[];
}

/** The note for the preset this draft would apply. Undefined when that task has no saved preset. */
export function composerTaskPresetView(preset: TaskPreset, usingDefaults: boolean): ComposerTaskPresetView {
  const byKnob = new Map((preset.knobEffects ?? []).map((effect) => [effect.knob, effect]));
  const knobs = Object.entries(preset.knobs).flatMap(([knob, value]) => {
    if (value === undefined) return [];
    const effect = byKnob.get(knob);
    const effectText = effect
      ? formatKnobEffect(effect)
      : `combined suite ${Math.round(preset.presetPassRate * 100)}%, ${preset.presetTokensPerSecond.toFixed(1)} tok/s`;
    return [{
      knob,
      label: KNOB_LABEL[knob] ?? knob,
      valueText: formatKnobValue(value),
      effectText,
    }];
  });
  return { presetName: TASK_PRESET_NAME[preset.task], task: preset.task, usingDefaults, knobs };
}
