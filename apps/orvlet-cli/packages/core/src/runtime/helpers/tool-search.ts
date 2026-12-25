import { TOOL_SEARCH_TOOL_NAME, type Model, type ModelToolContract } from "@orvlet/contracts";
import {
  buildToolSearchDescription,
  collectLoadedDeferredToolNames,
  isDeferrableToolName,
  planToolSearch,
} from "../../tool/deferred-tools.js";
import { ToolVectorCache } from "../../tool/hybrid-tool-ranking.js";
import type { AgentRuntimeInternal } from "../internal.js";

/**
 * Per-runtime tool search state (specs/provider-neutral-models.md "Tool search"): the step's
 * deferrable tools, which ToolSearch searches, and the tools loaded so far, in load order. The
 * loaded list only grows, so a tool stays loaded for the rest of the session in this runtime.
 */
interface RuntimeToolSearchState {
  deferrable: readonly ModelToolContract[];
  readonly loaded: string[];
  /** Tools the current turn hides; never searchable, listed or loaded. */
  hidden: ReadonlySet<string> | null;
  /** Encoder vectors of tool documents (specs/hybrid-tool-search.md); in memory, per runtime. */
  vectors?: ToolVectorCache;
  /** Always-loaded tools already reported as over budget (one warning per set). */
  overBudgetWarned?: string;
}

const states = new WeakMap<object, RuntimeToolSearchState>();

function stateOf(runtime: object): RuntimeToolSearchState {
  let state = states.get(runtime);
  if (!state) {
    state = { deferrable: [], loaded: [], hidden: null };
    states.set(runtime, state);
  }
  return state;
}

/**
 * Records the tools the current turn hides. Every tool search plan from then on, including the
 * index ToolSearch searches, leaves them out.
 */
export function setRuntimeToolSearchHiddenTools(
  runtime: object,
  hidden: ReadonlySet<string> | null | undefined,
): void {
  const state = stateOf(runtime);
  state.hidden = hidden && hidden.size > 0 ? hidden : null;
  if (state.hidden) {
    const hiddenNames = state.hidden;
    state.deferrable = state.deferrable.filter((tool) => !hiddenNames.has(tool.name));
  }
}

/**
 * Rebuilds ToolSearch's deferred index in a step's tool list from `deferrable`. The list returned
 * by `getTools` was planned before the turn's hidden tools were recorded (the loop first reads the
 * full set so the withheld report can name what it removed), so its index can still list a tool
 * this turn hides; the provider must never see that name (specs/provider-neutral-models.md).
 */
export function rebuildToolSearchIndex(
  tools: readonly ModelToolContract[],
  deferrable: readonly ModelToolContract[],
): ModelToolContract[] {
  return tools.map((tool) => {
    if (tool.name !== TOOL_SEARCH_TOOL_NAME) return tool;
    const marker = "\n\nDeferred tools (";
    const base = tool.description?.split(marker)[0];
    return { ...tool, description: buildToolSearchDescription(base, deferrable) };
  });
}

/** Loads deferred tools for the rest of the session, as ToolSearch would (automatic selection). */
export function markRuntimeDeferredToolsLoaded(runtime: object, names: readonly string[]): void {
  const state = stateOf(runtime);
  for (const name of names) {
    if (state.hidden?.has(name)) continue;
    if (!state.loaded.includes(name)) state.loaded.push(name);
  }
}

/** Whether a deferred tool is already loaded in this runtime. */
export function isRuntimeDeferredToolLoaded(runtime: object, name: string): boolean {
  return stateOf(runtime).loaded.includes(name);
}

/** The runtime's cache of tool document vectors for meaning-based ranking. */
export function getRuntimeToolVectorCache(runtime: object): ToolVectorCache {
  const state = stateOf(runtime);
  state.vectors ??= new ToolVectorCache();
  return state.vectors;
}

/** The deferred tools ToolSearch can load for this runtime's current step. */
export function getRuntimeDeferredTools(runtime: object): readonly ModelToolContract[] {
  return stateOf(runtime).deferrable;
}

/**
 * Applies tool search to a step's tool list. `projected` is the list before the prompt profile
 * narrowed it, so ToolSearch is available in Compact too. Without a model (tool name lookups) the
 * list is returned without ToolSearch and nothing is recorded.
 */
export function applyRuntimeToolSearch(
  runtime: Pick<AgentRuntimeInternal, "messageHistory"> & { logger?: AgentRuntimeInternal["logger"] },
  stepSelected: readonly ModelToolContract[],
  stepProjected: readonly ModelToolContract[],
  model: Model | undefined,
  alwaysLoad?: ReadonlySet<string>,
  /** Step offered the whole tool set: the specialised built-in families are deferrable too (specs/provider-neutral-models.md). */
  specialisedBuiltIns = false,
): ModelToolContract[] {
  const deferrableOptions = { specialisedBuiltIns };
  if (!model) return stepSelected.filter((tool) => tool.name !== TOOL_SEARCH_TOOL_NAME);
  const state = stateOf(runtime);
  const hidden = state.hidden;
  const visible = (tool: ModelToolContract) => !hidden?.has(tool.name);
  const selected = hidden ? stepSelected.filter(visible) : stepSelected;
  const projected = hidden ? stepProjected.filter(visible) : stepProjected;
  const toolSearch = projected.find((tool) => tool.name === TOOL_SEARCH_TOOL_NAME);
  if (toolSearch) {
    const deferrableNames = new Set(
      selected.map((tool) => tool.name).filter((name) => isDeferrableToolName(name, deferrableOptions)),
    );
    const messages = runtime.messageHistory
      .borrowReadOnlyRuntimeEntries()
      .flatMap((entry) => (entry.kind === "attachment" ? [] : [entry.message]));
    for (const name of collectLoadedDeferredToolNames(messages, deferrableNames)) {
      if (hidden?.has(name)) continue;
      if (!state.loaded.includes(name)) state.loaded.push(name);
    }
  }
  const plan = planToolSearch({
    tools: selected,
    toolSearch,
    contextWindow: model.properties.contextWindow,
    loadedOrder: state.loaded,
    ...(alwaysLoad ? { alwaysLoad } : {}),
    specialisedBuiltIns,
  });
  state.deferrable = plan.active ? plan.deferrable : [];
  if (plan.alwaysLoadOverBudget.length > 0) {
    const key = plan.alwaysLoadOverBudget.join("\n");
    if (state.overBudgetWarned !== key) {
      state.overBudgetWarned = key;
      runtime.logger?.warn("Always-loaded MCP tools exceed their budget and stay deferred", {
        event: "tool_search.always_load.over_budget",
        module: "core.runtime",
        tools: plan.alwaysLoadOverBudget,
      });
    }
  }
  if (plan.active && model.deferredToolActivation === true) {
    // Every deferrable tool is declared from the first request with deferLoading, in the fixed tool
    // order, so `tools` never changes when one is loaded; loads are tool-addition history entries
    // (specs/anthropic-5x-compatibility.md "Deferred tools").
    // Always-loaded tools are declared without deferLoading (specs/mcp-always-loaded-tools.md).
    const loadedNames = new Set(state.loaded);
    const alwaysNames = new Set(plan.alwaysLoaded);
    return [
      ...plan.tools.filter(
        (tool) =>
          !isDeferrableToolName(tool.name, deferrableOptions) ||
          (!loadedNames.has(tool.name) && !alwaysNames.has(tool.name)),
      ),
      ...plan.deferrable.map((tool) => (alwaysNames.has(tool.name) ? tool : { ...tool, deferLoading: true })),
    ];
  }
  return plan.tools;
}

/** The deferred tools loaded so far in this runtime that the current step can offer, in load order. */
export function getRuntimeLoadedDeferredToolNames(runtime: object): string[] {
  const state = stateOf(runtime);
  const offered = new Set(state.deferrable.map((tool) => tool.name));
  return state.loaded.filter((name) => offered.has(name));
}

/**
 * The tool names a model may call in a step (specs/tool-approvals.md "Only offered tools run"):
 * the tools sent with the request, plus, while ToolSearch is offered, the deferred tools it can
 * load, because a deferred tool called by its exact name runs without a search first. Tools the
 * turn hides are never included.
 */
export function resolveOfferedToolNames(
  tools: readonly Pick<ModelToolContract, "name">[],
  deferred: readonly Pick<ModelToolContract, "name">[],
  hidden?: ReadonlySet<string> | null,
): ReadonlySet<string> {
  const names = new Set(tools.map((tool) => tool.name));
  if (names.has(TOOL_SEARCH_TOOL_NAME)) {
    for (const tool of deferred) {
      if (!hidden?.has(tool.name)) names.add(tool.name);
    }
  }
  return names;
}
