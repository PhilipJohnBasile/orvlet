// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Row 2927 (specs/task-knob-tuning.md, "Presets and automatic application"): a request to an Orvlet Engine
// model with saved task presets takes the preset of its task kind for every knob the request leaves unset.
// Precedence: request (which already carries the user's and the agent profile's choices) > task preset >
// model card (filled later by samplingFor) > engine default.
import {
  applyTaskPreset,
  classifyTask,
  DEFAULT_VISION_PERCEPTION_PRESET,
  hasVisionPerceptionCue,
  type TaskKind,
} from "@orvlet/shared/task-tuning";
import { getCurrentModelInvocationContext, type ModelRequestTaskKnobs } from "@orvlet/contracts";
import type { AiSdkModelTextRequest, ResolvedAiSdkModel } from "./runner-runtime.js";

/** Tools that edit or run code: their presence in an agent request marks it as coding work. */
const CODE_TOOL = /(^|[_.-])(edit|write|apply_?patch|multi_?edit|bash|shell|exec|run_?command|notebook)([_.-]|$)/iu;

function isImageContentPart(part: unknown): boolean {
  if (!part || typeof part !== "object") return false;
  const record = part as { type?: unknown; mediaType?: unknown; mimeType?: unknown };
  if (record.type === "image" || record.type === "image_url") return true;
  if (record.type === "file") {
    const media = typeof record.mediaType === "string"
      ? record.mediaType
      : typeof record.mimeType === "string"
        ? record.mimeType
        : "";
    if (media.toLowerCase().startsWith("image/")) return true;
  }
  return false;
}

function inspectMessages(request: AiSdkModelTextRequest): { text: string; length: number; hasImages: boolean } {
  const chunks: string[] = [];
  let length = 0;
  let hasImages = false;
  for (const message of request.messages) {
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") {
      length += content.length;
      chunks.push(content);
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (isImageContentPart(part)) hasImages = true;
        const text = (part as { text?: unknown }).text;
        if (typeof text === "string") {
          length += text.length;
          chunks.push(text);
        }
      }
    }
  }
  return { text: chunks.join("\n"), length, hasImages };
}

function explicitThinking(request: AiSdkModelTextRequest): boolean | undefined {
  const options = request.providerOptions ?? {};
  for (const value of Object.values(options)) {
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    const kwargs = record.chat_template_kwargs as Record<string, unknown> | undefined;
    if (typeof kwargs?.enable_thinking === "boolean") return kwargs.enable_thinking;
    if (typeof record.enable_thinking === "boolean") return record.enable_thinking;
    if (typeof record.thinking === "boolean") return record.thinking;
    if (record.thinking && typeof record.thinking === "object") {
      const type = (record.thinking as { type?: unknown }).type;
      if (type === "enabled" || type === "adaptive") return true;
      if (type === "disabled") return false;
    }
    if (typeof record.reasoning_effort === "string") return record.reasoning_effort !== "none";
    if (typeof record.reasoningEffort === "string") return record.reasoningEffort !== "none";
  }
  return undefined;
}

function explicitMaxImageTokens(request: AiSdkModelTextRequest): number | undefined {
  const options = request.providerOptions ?? {};
  for (const value of Object.values(options)) {
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    const raw = record.max_image_tokens ?? record.maxImageTokens;
    if (typeof raw === "number" && Number.isInteger(raw)) return raw;
  }
  return undefined;
}

/** The task kind of one request, from what it carries (specs/task-knob-tuning.md, task classification). */
export function requestTaskKind(request: AiSdkModelTextRequest): TaskKind {
  const tools = request.tools ?? [];
  const inspected = inspectMessages(request);
  return classifyTask({
    agentMode: tools.length > 0,
    codeToolsOrFiles: tools.some((tool) => CODE_TOOL.test(String((tool as { name?: unknown }).name ?? ""))),
    toolsOffered: tools.length > 0,
    // About four characters per token; the classifier only compares against its long-document threshold.
    promptTokens: Math.round(inspected.length / 4),
    attachmentTokens: 0,
    thinkingOn: explicitThinking(request) === true,
    hasImages: inspected.hasImages,
    visionPerceptionCue: hasVisionPerceptionCue(inspected.text, inspected.hasImages),
  });
}

export interface AppliedTaskPreset {
  readonly request: AiSdkModelTextRequest;
  readonly task?: TaskKind;
  /** The knobs the preset set on this request (those the request already set are not listed). */
  readonly applied: Partial<ModelRequestTaskKnobs>;
}

function requestSetReasoningEffort(request: AiSdkModelTextRequest): boolean {
  const options = request.providerOptions ?? {};
  for (const value of Object.values(options)) {
    if (!value || typeof value !== "object") continue;
    const record = value as Record<string, unknown>;
    if (typeof record.reasoning_effort === "string" || typeof record.reasoningEffort === "string") return true;
  }
  return false;
}

/** Engine JSON fields for the knobs the preset applied. The fetch copies only keys the body lacks. */
export function taskPresetBodyFields(applied: Partial<ModelRequestTaskKnobs>, request: AiSdkModelTextRequest): Record<string, string | number | boolean> {
  const body: Record<string, string | number | boolean> = {};
  if (applied.minP !== undefined) body.min_p = applied.minP;
  if (applied.repetitionPenalty !== undefined) body.repetition_penalty = applied.repetitionPenalty;
  if (applied.presencePenalty !== undefined) body.presence_penalty = applied.presencePenalty;
  if (applied.maxImageTokens !== undefined) body.max_image_tokens = applied.maxImageTokens;
  if (applied.thinkingBudget !== undefined) body.thinking_budget = applied.thinkingBudget;
  if (applied.thinking !== undefined) {
    body.enable_thinking = applied.thinking;
    if (!requestSetReasoningEffort(request)) body.reasoning_effort = applied.thinking ? "medium" : "none";
  }
  if (applied.contextLength !== undefined) body.context_length = applied.contextLength;
  if (applied.kvPrecision !== undefined) body.kv_precision = applied.kvPrecision;
  if (applied.kvSizeTokens !== undefined) body.kv_size_tokens = applied.kvSizeTokens;
  if (applied.promptCacheRetention !== undefined) {
    body.prompt_cache_retention = applied.promptCacheRetention;
    body.ttl = applied.promptCacheRetention === "5m" ? 300 : 3600;
  }
  if (applied.draftDepth !== undefined) body.draft_depth = applied.draftDepth;
  if (applied.draftWidth !== undefined) body.draft_width = applied.draftWidth;
  return body;
}

/**
 * Fills the request's unset knobs from the preset of its task kind. Standard sampling fields go on
 * the request. The rest are recorded on the current invocation context so the Orvlet Engine fetch
 * can put them on the JSON body. A message that chose model-card defaults is left unchanged.
 */
export function withTaskPreset(request: AiSdkModelTextRequest, resolved: Pick<ResolvedAiSdkModel, "taskPresets" | "providerId">): AppliedTaskPreset {
  const invocation = getCurrentModelInvocationContext();
  if (invocation?.useModelCardDefaults === true) {
    invocation.taskPresetRequestFields = undefined;
    return { request, applied: {} };
  }
  const task = requestTaskKind(request);
  const providerKey = String(resolved.providerId).split(".")[0] ?? String(resolved.providerId);
  const savedPreset = resolved.taskPresets?.[task];
  const hasBuiltInVisionPreset =
    task === "vision-perception" && (providerKey === "orvlet-engine" || resolved.taskPresets !== undefined);
  const preset: ModelRequestTaskKnobs | undefined = hasBuiltInVisionPreset
    ? { ...DEFAULT_VISION_PERCEPTION_PRESET, ...savedPreset }
    : savedPreset;
  if (!preset) return { request, task: resolved.taskPresets ? task : undefined, applied: {} };
  const requestThinking = explicitThinking(request);
  const requestMaxImageTokens = explicitMaxImageTokens(request);
  const explicit: ModelRequestTaskKnobs = {
    ...(request.temperature === undefined ? {} : { temperature: request.temperature }),
    ...(request.topP === undefined ? {} : { topP: request.topP }),
    ...(request.topK === undefined ? {} : { topK: request.topK }),
    ...(request.presencePenalty === undefined ? {} : { presencePenalty: request.presencePenalty }),
    ...(request.maxOutputTokens === undefined ? {} : { maxTokens: request.maxOutputTokens }),
    ...(requestThinking === undefined ? {} : { thinking: requestThinking }),
    ...(requestMaxImageTokens === undefined ? {} : { maxImageTokens: requestMaxImageTokens }),
  };
  const { knobs, sources } = applyTaskPreset({ request: explicit, override: {}, preset, card: {} });
  const applied: Partial<ModelRequestTaskKnobs> = {};
  for (const [key, source] of Object.entries(sources)) {
    if (source === "task preset") (applied as Record<string, unknown>)[key] = (knobs as Record<string, unknown>)[key];
  }
  const wire = taskPresetBodyFields(applied, request);
  if (invocation) invocation.taskPresetRequestFields = Object.keys(wire).length > 0 ? wire : undefined;
  const providerBody: Record<string, unknown> = {
    ...(applied.minP === undefined ? {} : { min_p: applied.minP }),
    ...(applied.repetitionPenalty === undefined ? {} : { repetition_penalty: applied.repetitionPenalty }),
    ...(applied.thinkingBudget === undefined ? {} : { thinking_budget: applied.thinkingBudget }),
    ...(applied.maxImageTokens === undefined ? {} : { max_image_tokens: applied.maxImageTokens }),
  };
  const providerOptions = Object.keys(providerBody).length === 0
    ? request.providerOptions
    : {
        ...request.providerOptions,
        [providerKey]: { ...(request.providerOptions?.[providerKey] as Record<string, unknown> | undefined), ...providerBody },
      };
  return {
    task,
    applied,
    request: {
      ...request,
      ...(applied.temperature === undefined ? {} : { temperature: applied.temperature }),
      ...(applied.topP === undefined ? {} : { topP: applied.topP }),
      ...(applied.topK === undefined ? {} : { topK: applied.topK }),
      ...(applied.presencePenalty === undefined ? {} : { presencePenalty: applied.presencePenalty }),
      ...(applied.maxTokens === undefined ? {} : { maxOutputTokens: applied.maxTokens }),
      ...(providerOptions ? { providerOptions } : {}),
    },
  };
}
