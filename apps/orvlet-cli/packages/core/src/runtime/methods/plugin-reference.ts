// plugin_reference reminder to inject at turn start.
// Contract: analyze canonical text → collected catalog →
// and collect live Skill/MCP/Subagent inventory → the cost-wheel model-only reminder.
// Failure semantics: dialogue fails open (an exception does not block this round); ability injection fails closed (not injected on exception).
import { toMcpToolName } from "../../mcp/index.js";
import {
  buildPluginReferenceReminderBody,
  extractPluginReferences,
  type LivePluginMcpServer,
  type LivePluginSkill,
  type LivePluginSubagent,
} from "../../plugin-reference/index.js";
import { buildPluginItemContextBody, extractPluginItemReferences } from "../../plugin-reference/mention-items.js";
import { createMessageId, traceContextToLogContext } from "../deps.js";
import type { TraceContext } from "../deps.js";
import type { AgentRuntimeInternal } from "../internal.js";

async function collectLiveMcpServers(
  runtime: AgentRuntimeInternal,
  traceContext: TraceContext,
  toolDisallowlist: readonly string[] | undefined,
): Promise<LivePluginMcpServer[]> {
  if (!runtime.mcpPort) return [];
  // A plugin mention can describe connected tools without waiting for an unrelated handshake.
  await runtime.initializeMcp(traceContext);
  const [statuses, tools] = await Promise.all([runtime.mcpPort.status(), runtime.mcpPort.listTools()]);
  const registeredToolNames = new Set(runtime.getTools().map((tool) => tool.name));
  // and the provider turn-loop: the tool filter keeps the same "full tool name" phrase;
  // Rules with parameters do not remove the whole tool from the provider's tools; the reminder extends the interpretation.
  const turnDisallowedToolNames = new Set(toolDisallowlist ?? []);
  const providerVisibleToolCounts = new Map<string, number>();
  for (const descriptor of tools) {
    if (runtime.taskDisabledMcpServers.has(descriptor.serverName)) continue;
    // provider-visible = at startup, tools first pass the Session-wide allow/disallow filter registration,
    // then again through this round's toolDisallowlist. Reason: the registry only sees 'hidden this round, registered overall.'
    // MCP tool visibility: the reminder would claim a provider that truly cannot reach the server.
    const toolName = toMcpToolName(descriptor);
    if (!registeredToolNames.has(toolName)) continue;
    if (turnDisallowedToolNames.has(toolName)) continue;
    providerVisibleToolCounts.set(
      descriptor.serverName,
      (providerVisibleToolCounts.get(descriptor.serverName) ?? 0) + 1,
    );
  }
  return Object.entries(statuses).map(([serverName, status]) => ({
    serverName,
    connected: status.status === "connected",
    providerVisibleToolCount: providerVisibleToolCounts.get(serverName) ?? 0,
  }));
}

function collectLivePluginSkills(runtime: AgentRuntimeInternal): LivePluginSkill[] {
  const skills: LivePluginSkill[] = [];
  for (const skill of runtime.skillLoadOutcome?.skills ?? []) {
    if (skill.source !== "plugin") continue;
    if (!skill.pluginName || !skill.qualifiedName) continue;
    skills.push({
      qualifiedName: skill.qualifiedName,
      pluginName: skill.pluginName,
      rootPath: skill.rootPath,
      source: skill.source,
    });
  }
  return skills;
}

function collectLivePluginSubagents(runtime: AgentRuntimeInternal): LivePluginSubagent[] {
  const subagents: LivePluginSubagent[] = [];
  for (const profile of runtime.config.subagents?.profiles ?? []) {
    const name = profile.name.trim();
    const path = profile.path?.trim();
    // Plugin profile: after bootstrap successfully parses config from Markdown, a path must be carried.
    // no path: interior/inline profiles cannot provide provenance back, so fail closed and skip.
    if (!name || !path) continue;
    subagents.push({ name, path });
  }
  return subagents;
}

export async function injectPluginReferenceReminderFromTurn(
  this: AgentRuntimeInternal,
  userInput: string,
  traceContext: TraceContext,
  toolDisallowlist?: readonly string[],
): Promise<void> {
  // Items a plugin exposes for `@` (specs/plugin-mention-items.md): resolved from the catalog alone, no MCP or skill lookup.
  const itemBody = buildPluginItemContextBody(extractPluginItemReferences(userInput), this.config.pluginReferenceCatalog);
  if (itemBody) {
    this.messageHistory.addAttachment("plugin_reference", itemBody);
    await this.persistSyntheticUserNoticeForSession({
      messageID: createMessageId(),
      sessionId: this.sessionId,
      source: "plugin_reference",
      text: itemBody,
      traceContext,
    });
  }
  // No reference is the absolute main path: No touch MCP/skills, Zero expenditure is returned.
  const extraction = extractPluginReferences(userInput);
  if (extraction.references.length === 0) {
    if (extraction.invalidCount > 0) {
      this.logger?.debug("Plugin reference parse rejected invalid destinations", {
        ...traceContextToLogContext(traceContext),
        event: "plugin_reference.parse.invalid",
        invalidCount: extraction.invalidCount,
        module: "core.runtime",
      });
    }
    return;
  }

  const startedAt = Date.now();
  try {
    const liveMcpServers = await collectLiveMcpServers(this, traceContext, toolDisallowlist);
    const liveSkills = collectLivePluginSkills(this);
    const liveSubagents = collectLivePluginSubagents(this);
    const result = buildPluginReferenceReminderBody({
      references: extraction.references,
      catalog: this.config.pluginReferenceCatalog,
      liveSkills,
      liveMcpServers,
      liveSubagents,
    });
    // Each round and message flow is the same number level → must debug (Production no-op), Export only controlled labels and countings.
    this.logger?.debug("Plugin reference reminder resolved", {
      ...traceContextToLogContext(traceContext),
      durationMs: Date.now() - startedAt,
      event: "plugin_reference.reminder.resolved",
      invalidCount: extraction.invalidCount,
      mcpServerCount: result.diagnostics.mcpServerCount,
      module: "core.runtime",
      referenceCount: extraction.references.length,
      resolvedPluginIds: result.diagnostics.resolvedPluginIds,
      skillCount: result.diagnostics.skillCount,
      subagentCount: result.diagnostics.subagentCount,
      skipped: result.diagnostics.skipped,
      truncated: result.diagnostics.truncated || extraction.truncatedCount > 0,
    });
    if (!result.body) return;
    this.messageHistory.addAttachment("plugin_reference", result.body);
    // Reason: Only Writing runtime attachment It’ll keep the heat session reminder, cold resume but lost,
    // The history of the message series is therefore wrong and damaged provider Prefix cache. Inject and then add model-only notice
    // The original, General hydration will be the same source rebuilt attachment, UI It does not produce user bubbles.
    await this.persistSyntheticUserNoticeForSession({
      messageID: createMessageId(),
      sessionId: this.sessionId,
      source: "plugin_reference",
      text: result.body,
      traceContext,
    });
  } catch (error) {
    // Dialogue fail open: reminder Generate failure does not affect the shipping round; ability to inject fail closed: Not to write any subtitles.
    this.logger?.debug("Plugin reference reminder generation failed", {
      ...traceContextToLogContext(traceContext),
      durationMs: Date.now() - startedAt,
      error: error instanceof Error ? error.message : String(error),
      event: "plugin_reference.reminder.failed",
      module: "core.runtime",
      referenceCount: extraction.references.length,
    });
  }
}
