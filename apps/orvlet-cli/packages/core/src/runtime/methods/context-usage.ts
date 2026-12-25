import {
  modelMessageContentToText,
  traceContextToLogContext,
  type ModelInputMessage,
  type TraceContext,
} from "../deps.js";
import {
  measureUtf8Bytes,
  findLatestUserMessageFromEnd,
  parseMcpToolName,
  stringifyForEstimation,
} from "../helpers/index.js";
import {
  buildCategoryBreakdown,
  messageRoleContributor,
  sectionContributor,
  skillContributor,
  toolContributor,
  type ContextUsageCategoryBreakdown,
} from "../helpers/context-usage-breakdown.js";
import {
  classifyContextComposition,
  CONTEXT_COMPOSITION_INSTRUCTION_SECTION_SOURCES,
  projectContextCompositionToUsageSources,
  toContextCompositionCategories,
} from "../context-composition/classifier.js";
import { compactContextUsageSnapshot } from "./context-usage-log-compact.js";
import { measureNestedAgentsMd } from "./nested-agents-md-usage.js";
import type {
  ActiveTurnSteeringState,
  ContextUsageCategory,
  ContextUsageToolDetail,
  DrainedPendingInputDiagnostics,
  RunModelTextRequestOptions,
} from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";

const CATEGORY_LABELS: Record<ContextUsageCategory["source"], string> = {
  system_prompt: "System prompt",
  meta_user_context: "Meta user context",
  instructions: "Instructions",
  memory: "Memory",
  skills: "Skills",
  tool_prompt: "Tool prompt",
  system_tool_schemas: "System tool schemas",
  mcp_tool_schemas: "MCP tool schemas",
  messages: "Messages",
};

export function logContextUsageSnapshot(
  this: AgentRuntimeInternal,
  options: RunModelTextRequestOptions,
  snapshot: Record<string, unknown> = this.buildContextUsageSnapshot(options),
): void {
  this.logger?.debug("Context usage snapshot", {
    ...traceContextToLogContext(options.traceContext),
    event: "context_usage_snapshot",
    module: "core.runtime",
    status: "completed",
    ...compactContextUsageSnapshot(snapshot),
  });
}

export function logModelRequestSteeringContext(
  this: AgentRuntimeInternal,
  options: {
    activeTurn?: ActiveTurnSteeringState;
    drained?: DrainedPendingInputDiagnostics;
    messages: ModelInputMessage[];
    modelStepCount: number;
    traceContext: TraceContext;
  },
): void {
  if (!options.activeTurn && !options.drained) return;

  const drainedCount = options.drained?.pendingInputIds.length ?? 0;
  const drainedTail = drainedCount > 0 ? options.messages.slice(-drainedCount) : [];
  const drainedInputVisibleAtTail =
    drainedCount > 0 &&
    drainedTail.length === drainedCount &&
    drainedTail.every((message) => message.role === "user");
  const messageTail = this.buildModelMessageTailDiagnostics(options.messages);

  this.logger?.debug("Model request steering context", {
    ...traceContextToLogContext(options.traceContext),
    activeTurnId: options.activeTurn?.turnId,
    activeTurnKind: options.activeTurn?.kind,
    activeTurnQueueLength: options.activeTurn?.pendingInputs.length,
    activeTurnSteerable: options.activeTurn?.steerable,
    drainedInputCount: drainedCount,
    drainedInputVisibleAtTail,
    drainedPendingInputIds: options.drained?.pendingInputIds,
    event: "model.request.steering_context",
    injectedMessageIds: options.drained?.injectedMessageIds,
    latestUserMessageFromEnd: findLatestUserMessageFromEnd(options.messages),
    messageCount: options.messages.length,
    messageTail,
    messageTailRoles: messageTail.map((message) => message.role),
    modelStepCount: options.modelStepCount,
    module: "core.runtime",
    status: "completed",
  });
}

export function buildModelMessageTailDiagnostics(
  this: AgentRuntimeInternal,
  messages: ModelInputMessage[],
  limit = 8,
): Array<Record<string, unknown>> {
  const tail = messages.slice(-limit);
  const startIndex = messages.length - tail.length;
  return tail.map((message, index) => ({
    contentBytes: measureUtf8Bytes(modelMessageContentToText(message.content)),
    contentBlockCount: Array.isArray(message.content) ? message.content.length : undefined,
    hasToolCalls: (message.toolCalls?.length ?? 0) > 0,
    index: startIndex + index,
    role: message.role,
    toolCallCount: message.toolCalls?.length ?? 0,
    toolCallId: message.toolCallId,
    toolName: message.toolName,
  }));
}

export function buildContextUsageSnapshot(
  this: AgentRuntimeInternal,
  options: RunModelTextRequestOptions,
): Record<string, unknown> {
  const contextSections = this.latestContextBuildResult?.sections ?? [];
  const skillDetails = this.buildSkillUsageDetails();
  const compositionBreakdown = classifyContextComposition({
    sections: contextSections,
    messages: options.messages,
    sourceEntries: options.sourceEntries,
    tools: options.tools,
    skillItems: skillDetails.map((skill) => ({
      name: skill.name,
      chars: skill.chars,
      tokens: skill.tokens,
    })),
  });

  // Nested AGENTS.md reminders in history are counted under Instructions when not already attributed via sourceEntries.
  const nestedAlreadyAttributed = options.sourceEntries?.some(
    (entry) => entry?.metadata?.source === "nested_agents_md",
  );
  const nestedAgentsMd = nestedAlreadyAttributed
    ? undefined
    : measureNestedAgentsMd(this.messageHistory?.borrowReadOnlyRuntimeEntries() ?? []);

  const systemPromptSections = contextSections.map((section) => ({
    name: section.name,
    source: section.source,
    injectionTarget: section.injectionTarget,
    cacheHint: section.cacheHint,
    ...this.estimatedMetricFromKnown(section.chars, section.tokens, "medium"),
  }));
  const instructionSections: typeof systemPromptSections = [];
  const memorySections: typeof systemPromptSections = [];
  const splitSectionIndexes = new Set<number>();
  contextSections.forEach((section, index) => {
    const entry = systemPromptSections[index]!;
    if (section.source === "memory") {
      memorySections.push(entry);
      splitSectionIndexes.add(index);
    } else if (CONTEXT_COMPOSITION_INSTRUCTION_SECTION_SOURCES.has(section.source)) {
      instructionSections.push(entry);
      splitSectionIndexes.add(index);
    } else if (section.parts && section.parts.length > 0) {
      splitSectionIndexes.add(index);
      for (const part of section.parts) {
        if (part.chars <= 0) continue;
        const tokens =
          section.chars > 0 ? Math.round((section.tokens * part.chars) / section.chars) : 0;
        (part.kind === "memory" ? memorySections : instructionSections).push({
          ...entry,
          name: `${section.name} (${part.kind})`,
          ...this.estimatedMetricFromKnown(part.chars, tokens, "medium"),
        });
      }
    }
  });
  if (nestedAgentsMd) {
    instructionSections.push({
      name: `Nested AGENTS.md (${nestedAgentsMd.count} ${nestedAgentsMd.count === 1 ? "file" : "files"})`,
      source: "workspace_instructions",
      injectionTarget: "meta_user",
      cacheHint: "dynamic",
      ...this.estimatedMetricFromKnown(nestedAgentsMd.chars, nestedAgentsMd.tokens, "medium"),
    });
  }

  const unsplitSections = systemPromptSections.filter((_section, index) => !splitSectionIndexes.has(index));
  const systemSections = unsplitSections.filter(
    (section) =>
      section.injectionTarget === "system" &&
      section.source !== "skills" &&
      section.source !== "tools",
  );
  const metaUserSections = unsplitSections.filter(
    (section) => section.injectionTarget === "meta_user" && section.source !== "skills",
  );
  const toolPromptSections = systemPromptSections.filter((section) => section.source === "tools");

  const toolDetails: Array<ContextUsageToolDetail & { deferred?: boolean; isAppTool?: boolean }> =
    options.tools.map((tool) => {
      if (tool.deferLoading === true) {
        const stub = stringifyForEstimation({ name: tool.name, description: tool.description });
        const mcp = parseMcpToolName(tool.name);
        return {
          name: tool.name,
          source: mcp ? "mcp_tool" : "system_tool",
          serverName: mcp?.serverName,
          readOnly: tool.readOnly,
          sideEffectScope: tool.sideEffectScope,
          deferred: true,
          isAppTool: !mcp && tool.name.startsWith("app__"),
          ...this.estimatedMetric(stub, "low"),
        };
      }
      const detail = this.buildToolUsageDetail(tool);
      return {
        ...detail,
        isAppTool: detail.source === "system_tool" && tool.name.startsWith("app__"),
      };
    });
  const systemTools = toolDetails.filter((tool) => tool.source === "system_tool" && !tool.isAppTool);
  const appTools = toolDetails.filter((tool) => tool.isAppTool === true);
  const mcpTools = toolDetails.filter((tool) => tool.source === "mcp_tool");
  const deferredTools = toolDetails.filter((tool) => tool.deferred === true);
  const messageBreakdown = this.buildMessageRoleBreakdown(options.messages);

  const coarseTotals = projectContextCompositionToUsageSources(compositionBreakdown);
  if (nestedAgentsMd) {
    const existingInstructions = coarseTotals.find((entry) => entry.source === "instructions");
    if (existingInstructions) {
      existingInstructions.chars += nestedAgentsMd.chars;
      existingInstructions.tokens += nestedAgentsMd.tokens;
    } else {
      coarseTotals.push({
        source: "instructions",
        chars: nestedAgentsMd.chars,
        tokens: nestedAgentsMd.tokens,
      });
    }
    const existingMessages = coarseTotals.find((entry) => entry.source === "messages");
    if (existingMessages) {
      existingMessages.chars = Math.max(0, existingMessages.chars - nestedAgentsMd.chars);
      existingMessages.tokens = Math.max(0, existingMessages.tokens - nestedAgentsMd.tokens);
    }
  }

  const categories = coarseTotals
    .filter((entry) => entry.tokens > 0)
    .map((entry) =>
      this.buildContextUsageCategory(
        CATEGORY_LABELS[entry.source],
        entry.source,
        this.estimatedMetricFromKnown(
          entry.chars,
          entry.tokens,
          entry.source === "system_tool_schemas" || entry.source === "mcp_tool_schemas"
            ? "low"
            : "medium",
        ),
      ),
    );
  const totalTokens = categories.reduce((sum, category) => sum + category.tokens, 0);
  const totalChars = categories.reduce((sum, category) => sum + category.chars, 0);
  const categoriesWithPercent = categories.map((category) => ({
    ...category,
    percentTokens: totalTokens > 0 ? category.tokens / totalTokens : 0,
  }));
  const categoryBySource = new Map(
    categoriesWithPercent.map((category) => [category.source, category]),
  );

  const messagesCategory = compositionBreakdown.categories.find((entry) => entry.id === "messages");
  const conversationRoleBreakdown = (messagesCategory?.items ?? []).map((item) => ({
    role: item.name,
    count: item.count ?? 1,
    ...this.estimatedMetricFromKnown(item.chars, item.tokens, "medium"),
  }));

  const categoryBreakdown = [
    buildCategoryBreakdown(
      categoryBySource,
      "system_prompt",
      systemSections.map((section) => sectionContributor("system_prompt", section)),
    ),
    buildCategoryBreakdown(
      categoryBySource,
      "meta_user_context",
      metaUserSections.map((section) => sectionContributor("meta_user_context", section)),
    ),
    buildCategoryBreakdown(
      categoryBySource,
      "instructions",
      instructionSections.map((section) => sectionContributor("instructions", section)),
    ),
    buildCategoryBreakdown(
      categoryBySource,
      "memory",
      memorySections.map((section) => sectionContributor("memory", section)),
    ),
    buildCategoryBreakdown(
      categoryBySource,
      "skills",
      skillDetails.map((skill) => skillContributor("skills", skill)),
    ),
    buildCategoryBreakdown(
      categoryBySource,
      "tool_prompt",
      toolPromptSections.map((section) => sectionContributor("tool_prompt", section)),
    ),
    buildCategoryBreakdown(
      categoryBySource,
      "system_tool_schemas",
      [...systemTools, ...appTools].map((tool) => toolContributor("system_tool_schemas", tool)),
    ),
    buildCategoryBreakdown(
      categoryBySource,
      "mcp_tool_schemas",
      mcpTools.map((tool) => toolContributor("mcp_tool_schemas", tool)),
    ),
    buildCategoryBreakdown(
      categoryBySource,
      "messages",
      conversationRoleBreakdown.map((message) => messageRoleContributor(message)),
    ),
  ].filter((breakdown): breakdown is ContextUsageCategoryBreakdown => breakdown !== undefined);

  return {
    tokenMethod: "estimated",
    confidence: "low",
    tokenizer: "orvlet.estimateTokens.v1",
    totalChars,
    totalTokens,
    model: `${options.model.providerId}/${options.model.modelId}`,
    categories: categoriesWithPercent,
    compositionCategories: toContextCompositionCategories(compositionBreakdown),
    categoryBreakdown,
    systemPromptSections,
    systemTools,
    appTools,
    mcpTools,
    deferredTools,
    skills: skillDetails,
    messageBreakdown,
    warnings: [
      "Token totals are local estimates, not provider counts; actual tool schema tokens vary by provider serialization.",
      "System prompt prefixes are measured from context sections, while mid-conversation reminders, compact summaries, and deferred tool stubs are accounted separately.",
    ],
  };
}

export {
  classifyContextComposition,
  classifyContextHeadroom,
  contextCompositionUsageSource,
  previewDraftContextComposition,
  projectContextCompositionToUsageSources,
  toContextCompositionCategories,
} from "../context-composition/classifier.js";
export { buildContextUsageBreakdownFromSnapshot } from "./context-usage-details.js";
export { buildContextUsageCategory } from "./context-usage-details.js";
export { buildToolUsageDetail } from "./context-usage-details.js";
export { buildSkillUsageDetails } from "./context-usage-details.js";
export { buildMessageRoleBreakdown } from "./context-usage-details.js";
export { estimatedMetric } from "./context-usage-details.js";
export { estimatedMetricFromKnown } from "./context-usage-details.js";
export { sumMetrics } from "./context-usage-details.js";
