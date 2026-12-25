// Automatic selection of deferred tools and skills at the first model step of a user turn
// (specs/provider-neutral-models.md, "Automatic selection per request"). Selected deferred tools are
// loaded exactly as ToolSearch loads them; the reminder is added to the turn's history once, so
// later requests keep it in place (append-only, specs/anthropic-5x-compatibility.md "Per-turn
// reminders").

import type { ModelToolContract } from "@orvlet/contracts";
import { systemReminderAttachmentEntry, type RuntimeMessageEntry } from "../../agent/message-history.js";
import {
  CAPABILITY_SELECTION_MAX_SKILLS,
  CAPABILITY_SELECTION_MAX_TOOLS,
  buildCapabilitySelectionReminder,
  rankCapabilities,
} from "../../tool/capability-selection.js";
import { rankToolsHybrid } from "../../tool/hybrid-tool-ranking.js";
import {
  getRuntimeDeferredTools,
  getRuntimeToolVectorCache,
  isRuntimeDeferredToolLoaded,
  markRuntimeDeferredToolsLoaded,
} from "../helpers/tool-search.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { RegularTurnLoopState } from "./turn-loop-state.js";

/** The encoder may take this long when a turn starts; then the word matching alone decides. */
export const CAPABILITY_SELECTION_EMBED_DEADLINE_MS = 2_000;
/**
 * The hybrid ranking's best deferred tool is added only when its description is this similar to
 * the message (sentence-encoder cosine); weaker meaning matches stay for ToolSearch.
 */
export const CAPABILITY_SELECTION_SEMANTIC_MIN = 0.5;

/** The deferred tool whose meaning best matches the message, if clear; empty without a local encoder. */
async function semanticToolCandidates(
  runtime: AgentRuntimeInternal,
  state: RegularTurnLoopState,
  candidates: readonly ModelToolContract[],
): Promise<ModelToolContract[]> {
  const port = runtime.knowledgeSearchPort;
  if (!port?.embed || candidates.length === 0 || !state.input.trim()) return [];
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  state.turnAbortSignal?.addEventListener("abort", onAbort, { once: true });
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ranking = await Promise.race([
      rankToolsHybrid({
        tools: candidates,
        query: state.input,
        cache: getRuntimeToolVectorCache(runtime),
        embed: (texts, purpose) =>
          port.embed!({ sessionId: String(runtime.sessionId), texts, purpose, abortSignal: controller.signal }),
      }).catch(() => null),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => {
          controller.abort();
          resolve(null);
        }, CAPABILITY_SELECTION_EMBED_DEADLINE_MS);
      }),
    ]);
    // Only the best candidate, and only when it is clearly similar: loading is automatic.
    return (ranking?.ranked ?? [])
      .slice(0, 1)
      .filter((entry) => (entry.similarity ?? 0) >= CAPABILITY_SELECTION_SEMANTIC_MIN)
      .map((entry) => entry.tool);
  } finally {
    if (timer) clearTimeout(timer);
    state.turnAbortSignal?.removeEventListener("abort", onAbort);
  }
}

/** Decides the turn's selection once; returns the reminder body or "" when nothing matched. */
export async function selectTurnCapabilities(runtime: AgentRuntimeInternal, state: RegularTurnLoopState): Promise<string> {
  if (runtime.config.subagentContext || runtime.config.workflowActor || runtime.config.taskType === "subagent_child") {
    return "";
  }
  const offered = runtime.getTools(state.model);
  const deferred = getRuntimeDeferredTools(runtime).filter((tool) => !isRuntimeDeferredToolLoaded(runtime, tool.name));
  const tools = rankCapabilities(deferred, state.input, CAPABILITY_SELECTION_MAX_TOOLS);
  if (tools.length < CAPABILITY_SELECTION_MAX_TOOLS) {
    // Meaning too (specs/hybrid-tool-search.md): fills the free slots, never replaces a word match.
    const chosen = new Set(tools.map((tool) => tool.name));
    const semantic = await semanticToolCandidates(runtime, state, deferred);
    for (const tool of semantic) {
      if (tools.length >= CAPABILITY_SELECTION_MAX_TOOLS) break;
      if (!chosen.has(tool.name)) tools.push(tool);
    }
  }
  if (tools.length > 0) markRuntimeDeferredToolsLoaded(runtime, tools.map((tool) => tool.name));
  const skillToolOffered = offered.some((tool) => tool.name === "Skill");
  const skills = skillToolOffered
    ? rankCapabilities(
        (runtime.skillLoadOutcome?.skills ?? []).map((skill) => ({ name: skill.name, description: skill.description })),
        state.input,
        CAPABILITY_SELECTION_MAX_SKILLS,
      )
    : [];
  if (tools.length > 0 || skills.length > 0) {
    runtime.logger?.debug("Capabilities selected for the request", {
      event: "capability_selection.selected",
      module: "core.runtime",
      toolCount: tools.length,
      skillCount: skills.length,
    });
  }
  return buildCapabilitySelectionReminder({ tools, skills }) ?? "";
}

/** The selection reminder to add to the history at this turn's start; undefined when nothing was selected. */
export function capabilitySelectionEntryToAdd(body: string | undefined): RuntimeMessageEntry | undefined {
  return body ? systemReminderAttachmentEntry("capability_selection", body) : undefined;
}
