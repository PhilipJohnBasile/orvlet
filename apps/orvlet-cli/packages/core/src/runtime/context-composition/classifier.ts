// Pure unified context-composition classifier and side-effect-free draft preview
// (specs/context-accounting.md, row 3324 & Wave 4A-2).
import type { ModelMessageContentBlock, ModelUsage } from "@orvlet/contracts";
import {
  isKnownSystemReminderSource,
  isRuntimeAttachmentEntry,
  type ModelInputMessage,
  type RuntimeMessageEntry,
} from "../../agent/message-history.js";
import { persistedTokenUsageBaseline } from "../../agent/message-history-usage.js";
import type { ContextSection } from "../../context/types.js";
import { estimateTokens } from "../../context/utils.js";
import type { ModelToolContract } from "../deps.js";
import { isMetaUserContextMessage } from "../helpers/conversation.js";
import { buildProviderRequestMessages } from "../helpers/provider-request-messages.js";
import { parseMcpToolName, stringifyForEstimation } from "../helpers/tool-result.js";
import type { ContextUsageCategory } from "../types.js";

const APP_TOOL_NAME_PREFIX = "app__";
const REMINDER_SOURCE_CONTEXT_PREFIX = "context_prefix";
const REMINDER_SOURCE_SKILLS_LISTING = "skills_listing";
const REMINDER_SOURCE_NESTED_AGENTS_MD = "nested_agents_md";

export const CONTEXT_COMPOSITION_MAX_ITEMS = 200;
export const CONTEXT_COMPOSITION_MAX_ITEM_NAME_CHARS = 512;

export const CONTEXT_COMPOSITION_INSTRUCTION_SECTION_SOURCES: ReadonlySet<string> = new Set([
  "workspace_instructions", "promoted_harness", "extension_context", "inherited_instructions", "agent_profile",
]);

export const CONTEXT_COMPOSITION_CATEGORY_IDS = [
  "system_prompt", "meta_user_context", "instructions", "memory", "skills", "tool_prompt",
  "system_tool_schemas", "mcp_tool_schemas", "app_tool_schemas", "deferred_tool_schemas",
  "reminders", "compact_summary", "media", "messages",
] as const;

export type ContextCompositionCategoryId = (typeof CONTEXT_COMPOSITION_CATEGORY_IDS)[number];
export type ContextCompositionUsageSource = ContextUsageCategory["source"];
export type ContextCompositionToolOrigin = "system" | "mcp" | "app";
export type ContextHeadroomState = "safe" | "warning" | "critical" | "overflow";
export type ContextTokenMethod = "estimated" | "provider_usage";

export const CONTEXT_USAGE_SOURCE_ORDER: readonly ContextCompositionUsageSource[] = [
  "system_prompt", "meta_user_context", "instructions", "memory", "skills",
  "tool_prompt", "system_tool_schemas", "mcp_tool_schemas", "messages",
];

export interface ContextCompositionBreakdownItem {
  name: string; chars: number; tokens: number; count?: number; toolOrigin?: ContextCompositionToolOrigin;
}
export interface ContextCompositionBreakdownCategory {
  id: ContextCompositionCategoryId; chars: number; tokens: number; items: ContextCompositionBreakdownItem[];
}
export interface ContextCompositionBreakdown { categories: ContextCompositionBreakdownCategory[]; }
export interface ContextCompositionCategory {
  id: ContextCompositionCategoryId; tokens: number; chars: number; items?: Array<{ name: string; tokens: number }>;
}
export interface ContextCompositionNamedSize { name: string; chars: number; tokens: number; }
export type ContextCompositionSectionInput = Pick<
  ContextSection, "name" | "source" | "injectionTarget" | "chars" | "tokens"
> & { parts?: ReadonlyArray<{ kind: "instructions" | "memory"; chars: number }> };

export interface ContextCompositionClassifierInput {
  sections: readonly ContextCompositionSectionInput[]; messages: readonly ModelInputMessage[];
  originEntries?: readonly (readonly RuntimeMessageEntry[])[]; sourceEntries?: readonly (RuntimeMessageEntry | undefined)[];
  tools: readonly ModelToolContract[]; skillItems?: readonly ContextCompositionNamedSize[];
  instructionItems?: readonly ContextCompositionNamedSize[];
}

export interface ContextHeadroomAssessment {
  usedTokens: number; contextWindow: number | null; headroomTokens: number | null;
  utilization: number | null; headroomState: ContextHeadroomState | null; shouldTriggerCompaction: boolean;
}

export interface AuthoritativeContextTokensResult {
  tokenMethod: ContextTokenMethod; usedTokens: number; providerUsageTokens: number | null; estimatedTokens: number;
}

export interface DraftContextCompositionPreviewInput {
  sessionId: string; revision?: number; measuredAt?: number;
  model: { providerId: string; modelId: string; contextWindow?: number | null };
  sections: readonly ContextCompositionSectionInput[]; entries: readonly RuntimeMessageEntry[];
  pendingAnnouncements?: readonly RuntimeMessageEntry[]; tools: readonly ModelToolContract[];
  skillItems?: readonly ContextCompositionNamedSize[]; instructionItems?: readonly ContextCompositionNamedSize[];
  useMidConversationSystem?: boolean;
  /** Optional authoritative provider usage; takes precedence over heuristic estimates when present. */
  providerUsage?: ModelUsage | null;
}

export interface DraftContextCompositionPreview {
  sessionId: string; revision: number; phase: "draft-preview"; measuredAt: number;
  model: { providerId: string; modelId: string; contextWindow: number | null };
  tokenMethod: ContextTokenMethod; estimatedChars: number; estimatedTokens: number;
  usedTokens: number; providerUsageTokens: number | null; freeTokens: number | null;
  headroom: ContextHeadroomAssessment; categories: ContextCompositionCategory[];
  usageBreakdown: Array<{ source: ContextCompositionUsageSource; chars: number; tokens: number }>;
  breakdown: ContextCompositionBreakdown;
}

interface Accumulator { chars: number; tokens: number; items: Map<string, ContextCompositionBreakdownItem>; }
interface CompactSummaryMetadataShape { compactBoundary?: unknown; source?: string; inputPresentation?: string; }

export const truncateContextCompositionItemName = (name: string): string =>
  name.length <= CONTEXT_COMPOSITION_MAX_ITEM_NAME_CHARS ? name : `${name.slice(0, CONTEXT_COMPOSITION_MAX_ITEM_NAME_CHARS - 1)}…`;

/** Maps a fine composition category to Orvlet's stable coarse usage source enum. */
export function contextCompositionUsageSource(
  id: ContextCompositionCategoryId,
  toolOrigin?: ContextCompositionToolOrigin,
): ContextCompositionUsageSource {
  switch (id) {
    case "system_prompt": return "system_prompt";
    case "meta_user_context":
    case "reminders": return "meta_user_context";
    case "instructions": return "instructions";
    case "memory": return "memory";
    case "skills": return "skills";
    case "tool_prompt": return "tool_prompt";
    case "system_tool_schemas":
    case "app_tool_schemas": return "system_tool_schemas";
    case "mcp_tool_schemas": return "mcp_tool_schemas";
    case "deferred_tool_schemas": return toolOrigin === "mcp" ? "mcp_tool_schemas" : "system_tool_schemas";
    case "media":
    case "compact_summary":
    case "messages": return "messages";
  }
}

export function classifyContextHeadroom(usedTokens: number, contextWindow: number | null | undefined): ContextHeadroomAssessment {
  const normalizedWindow = typeof contextWindow === "number" && Number.isFinite(contextWindow) && contextWindow > 0 ? contextWindow : null;
  if (normalizedWindow === null) {
    return { usedTokens, contextWindow: null, headroomTokens: null, utilization: null, headroomState: null, shouldTriggerCompaction: false };
  }
  const utilization = usedTokens / normalizedWindow;
  const headroomState: ContextHeadroomState =
    utilization >= 1 ? "overflow" : utilization >= 0.95 ? "critical" : utilization >= 0.8 ? "warning" : "safe";
  return {
    usedTokens, contextWindow: normalizedWindow, headroomTokens: normalizedWindow - usedTokens,
    utilization, headroomState, shouldTriggerCompaction: utilization >= 0.95,
  };
}

/** Resolves authoritative token count, preferring provider_usage over local estimates whenever available. */
export function resolveAuthoritativeContextTokens(input: {
  estimatedTokens: number; providerUsage?: ModelUsage | null;
  messages?: readonly ModelInputMessage[]; sourceEntries?: readonly (RuntimeMessageEntry | undefined)[];
}): AuthoritativeContextTokensResult {
  const authoritative =
    readProviderUsageTokens(input.providerUsage) ??
    readAnchoredEntryProviderTokens(input.messages ?? [], input.sourceEntries ?? []);
  if (authoritative !== undefined) {
    return { tokenMethod: "provider_usage", usedTokens: authoritative, providerUsageTokens: authoritative, estimatedTokens: input.estimatedTokens };
  }
  return { tokenMethod: "estimated", usedTokens: input.estimatedTokens, providerUsageTokens: null, estimatedTokens: input.estimatedTokens };
}

export function classifyContextComposition(input: ContextCompositionClassifierInput): ContextCompositionBreakdown {
  const accumulators = new Map<ContextCompositionCategoryId, Accumulator>(
    CONTEXT_COMPOSITION_CATEGORY_IDS.map((id) => [id, { chars: 0, tokens: 0, items: new Map() }]),
  );

  const add = (id: ContextCompositionCategoryId, item: ContextCompositionBreakdownItem, countsTowardTotal = true) => {
    const accumulator = accumulators.get(id)!;
    if (countsTowardTotal) { accumulator.chars += item.chars; accumulator.tokens += item.tokens; }
    const key = `${item.toolOrigin ?? ""}\0${item.name}`;
    const existing = accumulator.items.get(key);
    if (!existing) { accumulator.items.set(key, { ...item }); return; }
    existing.chars += item.chars;
    existing.tokens += item.tokens;
    if (item.count !== undefined) existing.count = (existing.count ?? 0) + item.count;
  };

  const flags = {
    hasContextPrefixMessages: hasMessageWithSource(input, REMINDER_SOURCE_CONTEXT_PREFIX),
    hasSkillsListingMessages: hasMessageWithSource(input, REMINDER_SOURCE_SKILLS_LISTING),
  };
  for (const section of input.sections) classifySection(section, (id, item) => add(id, item), flags);

  let seenNonSystemMessage = false;
  input.messages.forEach((message, index) => {
    const isLeadingSystemMessage = message.role === "system" && !seenNonSystemMessage;
    if (message.role !== "system") seenNonSystemMessage = true;
    let remainingContent = message.content;
    if (Array.isArray(message.content)) {
      const nonMedia: ModelMessageContentBlock[] = [];
      for (const block of message.content) {
        const mediaItem = classifyMediaBlock(block);
        if (mediaItem) add("media", mediaItem);
        else nonMedia.push(block);
      }
      if (nonMedia.length !== message.content.length) {
        if (nonMedia.length === 0 && (message.toolCalls?.length ?? 0) === 0 && message.toolCallId === undefined) return;
        remainingContent = nonMedia;
      }
    }
    const content = stringifyForEstimation({
      role: message.role, content: remainingContent, toolCalls: message.toolCalls,
      toolCallId: message.toolCallId, toolName: message.toolName,
    });
    const origins = input.originEntries?.[index];
    const hasSections = input.sections.length > 0;
    const parts = origins && origins.length > 0
      ? origins.map((origin) => ({
          placement: entryCategory(origin, entryMessage(origin) ?? message, { isLeadingSystemMessage, hasSections }),
          weight: originWeight(origin),
        }))
      : [{ placement: entryCategory(input.sourceEntries?.[index], message, { isLeadingSystemMessage, hasSections }), weight: 1 }];
    const shares = apportion({ chars: content.length, tokens: estimateTokens(content) }, parts.map((part) => part.weight));
    parts.forEach((part, partIndex) => {
      if (!part.placement) return;
      add(part.placement.id, { name: part.placement.itemName, ...shares[partIndex]!, ...(part.placement.id === "messages" ? { count: 1 } : {}) });
    });
  });

  for (const tool of input.tools) {
    const { id, content, toolOrigin } = toolCategory(tool);
    add(id, { name: tool.name, chars: content.length, tokens: estimateTokens(content), ...(toolOrigin ? { toolOrigin } : {}) });
  }

  const skills = accumulators.get("skills")!;
  if (skills.tokens > 0 && (input.skillItems?.length ?? 0) > 0) {
    skills.items.clear();
    for (const item of input.skillItems ?? []) add("skills", item, false);
  }
  const instructions = accumulators.get("instructions")!;
  if (instructions.tokens > 0 && (input.instructionItems?.length ?? 0) > 0) {
    instructions.items.clear();
    for (const item of input.instructionItems ?? []) add("instructions", item, false);
  }

  return {
    categories: CONTEXT_COMPOSITION_CATEGORY_IDS.map((id) => {
      const accumulator = accumulators.get(id)!;
      return { id, chars: accumulator.chars, tokens: accumulator.tokens, items: [...accumulator.items.values()] };
    }),
  };
}

export function projectContextCompositionToUsageSources(
  breakdown: ContextCompositionBreakdown,
): Array<{ source: ContextCompositionUsageSource; chars: number; tokens: number }> {
  const totals = new Map<ContextCompositionUsageSource, { chars: number; tokens: number }>();
  const add = (source: ContextCompositionUsageSource, chars: number, tokens: number) => {
    const current = totals.get(source) ?? { chars: 0, tokens: 0 };
    current.chars += chars;
    current.tokens += tokens;
    totals.set(source, current);
  };
  for (const category of breakdown.categories) {
    if (category.id === "deferred_tool_schemas") {
      for (const item of category.items) add(contextCompositionUsageSource(category.id, item.toolOrigin), item.chars, item.tokens);
      continue;
    }
    add(contextCompositionUsageSource(category.id), category.chars, category.tokens);
  }
  return CONTEXT_USAGE_SOURCE_ORDER.flatMap((source) => {
    const total = totals.get(source);
    return total && total.tokens > 0 ? [{ source, ...total }] : [];
  });
}

/** Projects internal breakdown to wire-safe metadata: drops zero categories, caps at 200 items and 512-char names. */
export function toContextCompositionCategories(breakdown: ContextCompositionBreakdown): ContextCompositionCategory[] {
  return breakdown.categories
    .filter((category) => category.tokens > 0)
    .map((category) => {
      const items = category.items
        .filter((item) => item.name.length > 0)
        .toSorted((left, right) => right.tokens - left.tokens)
        .slice(0, CONTEXT_COMPOSITION_MAX_ITEMS)
        .map((item) => ({ name: truncateContextCompositionItemName(item.name), tokens: item.tokens }));
      return { id: category.id, tokens: category.tokens, chars: category.chars, ...(items.length > 0 ? { items } : {}) };
    });
}

/**
 * Pure, side-effect-free draft preview: simulates provider projection on a cloned copy of entries
 * and pending announcements without persisting anything, mutating runtime state, or promoting deferred sessions.
 */
export function previewDraftContextComposition(input: DraftContextCompositionPreviewInput): DraftContextCompositionPreview {
  const projected = buildProviderRequestMessages({
    entries: [...input.entries, ...(input.pendingAnnouncements ?? [])],
    applyCacheControl: false,
    useMidConversationSystem: input.useMidConversationSystem,
  });
  const breakdown = classifyContextComposition({
    sections: input.sections, messages: projected.messages, sourceEntries: projected.sourceEntries,
    tools: input.tools, skillItems: input.skillItems, instructionItems: input.instructionItems,
  });
  const estimatedChars = breakdown.categories.reduce((sum, category) => sum + category.chars, 0);
  const estimatedTokens = breakdown.categories.reduce((sum, category) => sum + category.tokens, 0);
  const resolved = resolveAuthoritativeContextTokens({
    estimatedTokens, providerUsage: input.providerUsage,
    messages: projected.messages, sourceEntries: projected.sourceEntries,
  });
  const headroom = classifyContextHeadroom(resolved.usedTokens, input.model.contextWindow ?? null);
  return {
    sessionId: input.sessionId, revision: input.revision ?? 0, phase: "draft-preview",
    measuredAt: input.measuredAt ?? Date.now(),
    model: { providerId: input.model.providerId, modelId: input.model.modelId, contextWindow: headroom.contextWindow },
    tokenMethod: resolved.tokenMethod, estimatedChars, estimatedTokens,
    usedTokens: resolved.usedTokens, providerUsageTokens: resolved.providerUsageTokens,
    freeTokens: headroom.headroomTokens === null ? null : Math.max(0, headroom.headroomTokens),
    headroom, categories: toContextCompositionCategories(breakdown),
    usageBreakdown: projectContextCompositionToUsageSources(breakdown), breakdown,
  };
}

function classifyMediaBlock(block: ModelMessageContentBlock): ContextCompositionBreakdownItem | undefined {
  if (block.type === "image") {
    const tokens = block.detail === "low" ? 85 : block.detail === "high" || block.detail === "original" ? 1_600 : 1_000;
    return { name: `image:${block.source?.placeholder ?? block.source?.path ?? block.mediaType}`, chars: tokens * 4, tokens, count: 1 };
  }
  if (block.type === "video") {
    const bytes = block.source?.sizeBytes ?? Math.floor(block.dataUrl.length * 0.75);
    const tokens = bytes > 0 ? Math.max(1_000, Math.min(16_000, Math.ceil(bytes / 2_048))) : 2_000;
    return { name: `video:${block.source?.placeholder ?? block.source?.path ?? block.mediaType}`, chars: tokens * 4, tokens, count: 1 };
  }
  if (block.type === "file") {
    const mime = block.mediaType.trim().toLowerCase();
    if (!(mime === "application/pdf" || mime.startsWith("image/") || mime.startsWith("video/") || mime.startsWith("audio/") || (Boolean(block.dataUrl) && !block.text))) {
      return undefined;
    }
    const bytes = block.source?.sizeBytes ?? (block.dataUrl ? Math.floor(block.dataUrl.length * 0.75) : 0);
    const tokens = block.text && block.text.length > 0 ? estimateTokens(block.text) : bytes > 0 ? Math.max(256, Math.min(32_000, Math.ceil(bytes / 600))) : 1_500;
    return { name: `${mime === "application/pdf" ? "pdf" : "media"}:${block.name ?? block.source?.placeholder ?? block.source?.path ?? block.mediaType}`, chars: block.text?.length ?? tokens * 4, tokens, count: 1 };
  }
  return undefined;
}

function readProviderUsageTokens(usage: ModelUsage | null | undefined): number | undefined {
  if (!usage) return undefined;
  if (typeof usage.inputTokens === "number" && Number.isFinite(usage.inputTokens) && usage.inputTokens > 0) return Math.floor(usage.inputTokens);
  if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens) && usage.totalTokens > 0) {
    const output = typeof usage.outputTokens === "number" && Number.isFinite(usage.outputTokens) && usage.outputTokens > 0 ? Math.floor(usage.outputTokens) : 0;
    return Math.max(1, Math.floor(usage.totalTokens) - output);
  }
  const cacheSum = (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  return Number.isFinite(cacheSum) && cacheSum > 0 ? Math.floor(cacheSum) : undefined;
}

function readAnchoredEntryProviderTokens(
  messages: readonly ModelInputMessage[],
  sourceEntries: readonly (RuntimeMessageEntry | undefined)[],
): number | undefined {
  for (let i = Math.min(messages.length, sourceEntries.length) - 1; i >= 0; i -= 1) {
    const entry = sourceEntries[i];
    if (!entry || entry.kind === "attachment" || entry.message.role !== "assistant") continue;
    const baseline = persistedTokenUsageBaseline(entry.tokens);
    if (!baseline) continue;
    let incremental = 0;
    for (let j = baseline.contextUsageTokens === undefined ? i : i + 1; j < messages.length; j += 1) {
      incremental += estimateTokens(stringifyForEstimation(messages[j]));
    }
    return (baseline.contextUsageTokens ?? baseline.inputTokens) + incremental;
  }
  return undefined;
}

function classifySection(
  section: ContextCompositionSectionInput,
  add: (id: ContextCompositionCategoryId, item: ContextCompositionBreakdownItem) => void,
  flags: { hasContextPrefixMessages: boolean; hasSkillsListingMessages: boolean },
): void {
  if (section.source === "memory") return add("memory", { name: section.name, chars: section.chars, tokens: section.tokens });
  if (CONTEXT_COMPOSITION_INSTRUCTION_SECTION_SOURCES.has(section.source)) return add("instructions", { name: section.name, chars: section.chars, tokens: section.tokens });
  if (section.parts && section.parts.length > 0) {
    for (const part of section.parts) {
      if (part.chars <= 0) continue;
      add(part.kind === "memory" ? "memory" : "instructions", {
        name: `${section.name} (${part.kind})`, chars: part.chars, tokens: section.chars > 0 ? Math.round((section.tokens * part.chars) / section.chars) : 0,
      });
    }
    return;
  }
  if (section.source === "skills") { if (!flags.hasSkillsListingMessages) add("skills", { name: section.name, chars: section.chars, tokens: section.tokens }); return; }
  if (section.source === "tools") return add("tool_prompt", { name: section.name, chars: section.chars, tokens: section.tokens });
  if (section.injectionTarget === "system") return add("system_prompt", { name: section.name, chars: section.chars, tokens: section.tokens });
  if (!flags.hasContextPrefixMessages) add("meta_user_context", { name: section.name, chars: section.chars, tokens: section.tokens });
}

const hasMessageWithSource = (input: ContextCompositionClassifierInput, source: string): boolean =>
  Boolean(input.originEntries?.some((origins) => origins.some((origin) => origin.metadata?.source === source))) ||
  Boolean(input.sourceEntries?.some((entry) => entry?.metadata?.source === source));

const entryMessage = (entry: RuntimeMessageEntry): ModelInputMessage | undefined =>
  isRuntimeAttachmentEntry(entry) ? undefined : entry.message;

const originWeight = (entry: RuntimeMessageEntry): number =>
  Math.max(1, (isRuntimeAttachmentEntry(entry) ? entry.content : stringifyForEstimation(entry.message.content)).length);

function apportion(total: { chars: number; tokens: number }, weights: readonly number[]): Array<{ chars: number; tokens: number }> {
  if (weights.length === 1) return [total];
  const weightSum = weights.reduce((sum, weight) => sum + weight, 0);
  let charsLeft = total.chars;
  let tokensLeft = total.tokens;
  return weights.map((weight, index) => {
    if (index === weights.length - 1) return { chars: charsLeft, tokens: tokensLeft };
    const chars = Math.round((total.chars * weight) / weightSum);
    const tokens = Math.round((total.tokens * weight) / weightSum);
    charsLeft -= chars;
    tokensLeft -= tokens;
    return { chars, tokens };
  });
}

function entryCategory(
  entry: RuntimeMessageEntry | undefined, message: ModelInputMessage, context: { isLeadingSystemMessage: boolean; hasSections: boolean },
): { id: ContextCompositionCategoryId; itemName: string } | undefined {
  const metadata = entry?.metadata as CompactSummaryMetadataShape | undefined;
  if (metadata?.compactBoundary === true || metadata?.source === "compact_summary") return { id: "compact_summary", itemName: "compact_summary" };
  if (!metadata) {
    if (message.role === "system") return context.isLeadingSystemMessage && context.hasSections ? undefined : { id: "reminders", itemName: "mcs_system_reminder" };
    return isMetaUserContextMessage(message) ? { id: "reminders", itemName: "system_reminder" } : { id: "messages", itemName: message.role };
  }
  if (metadata.inputPresentation === "task_notification") return { id: "messages", itemName: message.role };
  if (metadata.source === REMINDER_SOURCE_CONTEXT_PREFIX) return { id: "meta_user_context", itemName: REMINDER_SOURCE_CONTEXT_PREFIX };
  if (metadata.source === REMINDER_SOURCE_SKILLS_LISTING) return { id: "skills", itemName: REMINDER_SOURCE_SKILLS_LISTING };
  if (metadata.source === REMINDER_SOURCE_NESTED_AGENTS_MD) return { id: "instructions", itemName: REMINDER_SOURCE_NESTED_AGENTS_MD };
  if ((metadata.source && isKnownSystemReminderSource(metadata.source)) || (entry && isRuntimeAttachmentEntry(entry))) {
    return { id: "reminders", itemName: metadata.source ?? "system_reminder" };
  }
  return { id: "messages", itemName: message.role };
}

function toolCategory(tool: ModelToolContract): { id: ContextCompositionCategoryId; content: string; toolOrigin?: ContextCompositionToolOrigin } {
  const isMcp = parseMcpToolName(tool.name) !== undefined;
  const isApp = !isMcp && tool.name.startsWith(APP_TOOL_NAME_PREFIX);
  if (tool.deferLoading === true) {
    return { id: "deferred_tool_schemas", content: stringifyForEstimation({ name: tool.name, description: tool.description }), toolOrigin: isMcp ? "mcp" : isApp ? "app" : "system" };
  }
  return {
    id: isMcp ? "mcp_tool_schemas" : isApp ? "app_tool_schemas" : "system_tool_schemas",
    content: stringifyForEstimation({ name: tool.name, description: tool.description, inputSchema: tool.inputSchema }),
  };
}
