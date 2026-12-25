// Tool search: deferring connected MCP and plugin tool schemas (and specialised built-in families) behind ToolSearch
// (specs/provider-neutral-models.md "Tool search"). Pure functions; the runtime keeps the state.

import {
  modelMessageContentToText,
  TOOL_SEARCH_DEFAULT_MAX_RESULTS,
  TOOL_SEARCH_MAX_RESULTS,
  TOOL_SEARCH_TOOL_NAME,
  type ModelMessageContent,
  type ModelToolContract,
} from "@orvlet/contracts";
import { skillDependencyToolNames } from "./skill-mcp-dependency-marker.js";
import { estimateTokens } from "../context/utils.js";
import { mcpAlwaysLoadTokenBudget } from "@orvlet/shared/mcp-server-limits";

/** Browser Use runs through this tool; its description is its API reference and is never deferred. */
const BROWSER_USE_TOOL_NAME = "mcp__node_repl__js";

/** Share of the context window the deferrable schemas may take before tool search turns on. */
export const TOOL_SEARCH_SCHEMA_SHARE = 0.1;
/** Tools per window size above which tool search turns on, with a floor. */
export const TOOL_SEARCH_TOKENS_PER_TOOL = 4_096;
export const TOOL_SEARCH_MIN_TOOL_COUNT = 16;
/** Longest index line description. */
export const TOOL_SEARCH_INDEX_DESCRIPTION_MAX_CHARS = 100;

/**
 * Specialised built-in families deferred like connected tools (specs/provider-neutral-models.md
 * "Tool search"): each serves one kind of task, and their schemas would otherwise take a large
 * share of every request. Every other built-in tool is never deferred.
 */
export const SPECIALISED_BUILT_IN_TOOL_PREFIXES: readonly string[] = ["app_", "security_", "lsp_"];
export const SPECIALISED_BUILT_IN_TOOL_NAMES: ReadonlySet<string> = new Set([
  "CronCreate",
  "CronUpdate",
  "CronDelete",
  "CronList",
  "TeamBoard",
  "TeamChannel",
  "TeamDispatch",
  "TeamElect",
  "ExportGoogleWorkspace",
  "ReadGoogleSelection",
  "ProposeGoogleEdit",
  "ApplyGoogleEdit",
  "CreateDocument",
  "EditDocumentElements",
  "CreateMotion",
  "EditMotion",
  "ReadMotion",
  "campaign_report",
  "campaign_change_file",
  "merchant_feeds",
  "scam_review",
  "SaveRoutine",
  "RunRoutine",
  "TerminalStart",
  "TerminalWrite",
  "TerminalRead",
  "TerminalClose",
  "TerminalList",
  "Debug",
  "IosSimulator",
  "EngineBuild",
  "PluginManager",
  "SpecGrep",
  "SpecGet",
  "SpecSlice",
  "SpecCreate",
  "SpecEditFrontmatter",
  "SpecValidate",
  "SpecLinkRepair",
  "Canvas",
  "Whiteboard",
  "Chart",
  "PreviewMockup",
  "html_preview",
  "publish_html_page",
  "present",
  "ConveneCouncil",
  "CsvFanout",
]);

export interface DeferrableToolOptions {
  /** True for a step offered the whole tool set (Full, or no profile): the specialised built-in families are deferrable too. */
  readonly specialisedBuiltIns?: boolean;
}

/**
 * Family members that stay loaded: the runtime's feedback-report reminder asks the model to call
 * app_draft_feedback_report, so its schema is always sent (specs/app-control-tools.md).
 */
const SPECIALISED_BUILT_IN_TOOL_EXCEPTIONS: ReadonlySet<string> = new Set(["app_draft_feedback_report"]);

/** Whether a built-in tool belongs to one of the specialised families. */
export function isSpecialisedBuiltInToolName(name: string): boolean {
  if (SPECIALISED_BUILT_IN_TOOL_EXCEPTIONS.has(name)) return false;
  return SPECIALISED_BUILT_IN_TOOL_NAMES.has(name) || SPECIALISED_BUILT_IN_TOOL_PREFIXES.some((prefix) => name.startsWith(prefix));
}

/**
 * Connected MCP, plugin and extension tools can be deferred, and in a step offered the whole tool
 * set (Full, or no profile) so can the specialised built-in families; every other built-in tool
 * never is.
 */
export function isDeferrableToolName(name: string, options: DeferrableToolOptions = {}): boolean {
  if (name.startsWith("ext__")) return true;
  if (name.startsWith("mcp__")) return name !== BROWSER_USE_TOOL_NAME;
  return options.specialisedBuiltIns === true && isSpecialisedBuiltInToolName(name);
}

/** The tokens a tool's schema costs in a request, estimated like the rest of the prompt. */
export function estimateToolSchemaTokens(tool: ModelToolContract): number {
  return estimateTokens(
    JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema }),
  );
}

/** Whether tool search is active for these deferrable tools and the step's context window. */
export function isToolSearchActive(
  deferrable: readonly ModelToolContract[],
  contextWindow: number | undefined,
): boolean {
  if (deferrable.length === 0 || !contextWindow || contextWindow <= 0) return false;
  const countThreshold = Math.max(
    TOOL_SEARCH_MIN_TOOL_COUNT,
    Math.floor(contextWindow / TOOL_SEARCH_TOKENS_PER_TOOL),
  );
  if (deferrable.length > countThreshold) return true;
  const tokens = deferrable.reduce((sum, tool) => sum + estimateToolSchemaTokens(tool), 0);
  return tokens > contextWindow * TOOL_SEARCH_SCHEMA_SHARE;
}

/** The first sentence of a description, at most 100 characters, on one line. */
export function indexDescription(description: string | undefined): string {
  const flat = (description ?? "").replace(/\s+/g, " ").trim();
  if (!flat) return "";
  const sentenceEnd = flat.search(/[.!?](\s|$)/);
  const sentence = sentenceEnd >= 0 ? flat.slice(0, sentenceEnd + 1) : flat;
  if (sentence.length <= TOOL_SEARCH_INDEX_DESCRIPTION_MAX_CHARS) return sentence;
  return `${sentence.slice(0, TOOL_SEARCH_INDEX_DESCRIPTION_MAX_CHARS - 1).trimEnd()}…`;
}

/** The compact index appended to ToolSearch's description, in the fixed tool order. */
export function buildDeferredToolIndex(deferred: readonly ModelToolContract[]): string {
  return deferred
    .map((tool) => {
      const description = indexDescription(tool.description);
      return description ? `- ${tool.name}: ${description}` : `- ${tool.name}`;
    })
    .join("\n");
}

export function buildToolSearchDescription(
  baseDescription: string | undefined,
  deferred: readonly ModelToolContract[],
): string {
  return [
    baseDescription?.trim() ?? "",
    "",
    `Deferred tools (${deferred.length}), name: summary:`,
    buildDeferredToolIndex(deferred),
  ].join("\n");
}

/** Splits a tool name into lower-case words: `__`, `_`, `-` and case changes separate words. */
export function toolNameWords(name: string): string[] {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/__|[_\-\s.]+/)
    .flatMap((part) => part.split(/\s+/))
    .map((part) => part.toLowerCase())
    .filter(Boolean);
}

function queryWords(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 0);
}

export interface ToolSearchResult {
  readonly tools: ModelToolContract[];
  /** Names in a `select:` query that are not deferred tools. */
  readonly unknown: string[];
}

/**
 * `select:A,B` returns exactly those tools; otherwise tools are ranked by how many query words
 * match their name words (weighted above description matches), ties keeping the tool order.
 */
export function searchDeferredTools(
  deferred: readonly ModelToolContract[],
  query: string,
  maxResults: number = TOOL_SEARCH_DEFAULT_MAX_RESULTS,
): ToolSearchResult {
  const limit = Math.max(1, Math.min(TOOL_SEARCH_MAX_RESULTS, Math.floor(maxResults)));
  const trimmed = query.trim();
  if (trimmed.toLowerCase().startsWith("select:")) {
    const names = trimmed
      .slice("select:".length)
      .split(",")
      .map((name) => name.trim())
      .filter(Boolean);
    const byName = new Map(deferred.map((tool) => [tool.name, tool]));
    const tools: ModelToolContract[] = [];
    const unknown: string[] = [];
    for (const name of names) {
      const tool = byName.get(name);
      if (!tool) unknown.push(name);
      else if (!tools.includes(tool)) tools.push(tool);
    }
    return { tools: tools.slice(0, TOOL_SEARCH_MAX_RESULTS), unknown };
  }
  const words = queryWords(trimmed);
  if (words.length === 0) return { tools: [], unknown: [] };
  const scored = deferred
    .map((tool, order) => {
      const nameWords = toolNameWords(tool.name);
      const description = (tool.description ?? "").toLowerCase();
      let score = 0;
      for (const word of words) {
        if (nameWords.includes(word)) score += 10;
        else if (nameWords.some((nameWord) => nameWord.includes(word))) score += 6;
        else if (tool.name.toLowerCase().includes(word)) score += 4;
        if (description.includes(word)) score += 1;
      }
      return { tool, order, score };
    })
    .filter((entry) => entry.score > 0)
    .sort((left, right) => right.score - left.score || left.order - right.order);
  return { tools: scored.slice(0, limit).map((entry) => entry.tool), unknown: [] };
}

/** How a loaded tool is shown in a ToolSearch result; the loaded set is read back from this. */
export function formatLoadedToolSchema(tool: ModelToolContract): string {
  const body = JSON.stringify({
    ...(tool.description === undefined ? {} : { description: tool.description }),
    parameters: tool.inputSchema ?? { type: "object", properties: {} },
  });
  return `<tool name="${tool.name}">${body}</tool>`;
}

const LOADED_TOOL_PATTERN = /<tool name="([^"]+)">/g;

interface HistoryMessageLike {
  readonly role?: string;
  readonly content?: ModelMessageContent;
  readonly toolName?: string;
  readonly toolCalls?: readonly { readonly name: string }[];
}

/**
 * Deferred tools the conversation already loaded, in the order they were loaded: tools listed in
 * ToolSearch results and deferred tools the model called by name.
 */
export function collectLoadedDeferredToolNames(
  messages: Iterable<HistoryMessageLike>,
  deferrableNames: ReadonlySet<string>,
): string[] {
  const loaded: string[] = [];
  const add = (name: string) => {
    if (deferrableNames.has(name) && !loaded.includes(name)) loaded.push(name);
  };
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls ?? []) add(call.name);
      continue;
    }
    if (message.role === "tool" && message.toolName === TOOL_SEARCH_TOOL_NAME && message.content) {
      const text = modelMessageContentToText(message.content);
      for (const match of text.matchAll(LOADED_TOOL_PATTERN)) add(match[1]!);
    }
    // A skill's declared MCP servers (specs/skill-mcp-dependencies.md, "When a skill is used").
    if (message.role === "tool" && message.toolName === "Skill" && message.content) {
      for (const name of skillDependencyToolNames(modelMessageContentToText(message.content), deferrableNames)) add(name);
    }
  }
  return loaded;
}

export interface ToolSearchPlan {
  readonly active: boolean;
  /** The tools to send, in order. */
  readonly tools: ModelToolContract[];
  /** Every deferrable tool of the step (loaded or not), in the fixed tool order. */
  readonly deferrable: ModelToolContract[];
  /** Always-loaded tools sent within their budget (specs/mcp-always-loaded-tools.md). */
  readonly alwaysLoaded: string[];
  /** Always-loaded tools left deferred because the budget was used up. */
  readonly alwaysLoadOverBudget: string[];
}

/**
 * The always-loaded tools within the budget, in the fixed tool order, and those left deferred
 * (specs/mcp-always-loaded-tools.md).
 */
export function selectAlwaysLoadedTools(
  deferrable: readonly ModelToolContract[],
  alwaysLoad: ReadonlySet<string>,
  contextWindow: number | undefined,
): { loaded: ModelToolContract[]; overBudget: string[] } {
  const budget = mcpAlwaysLoadTokenBudget(contextWindow);
  const loaded: ModelToolContract[] = [];
  const overBudget: string[] = [];
  let used = 0;
  let full = false;
  for (const tool of deferrable) {
    if (!alwaysLoad.has(tool.name)) continue;
    const cost = estimateToolSchemaTokens(tool);
    if (!full && used + cost <= budget) {
      used += cost;
      loaded.push(tool);
    } else {
      // Admission stops at the first tool that does not fit, so the set stays a prefix.
      full = true;
      overBudget.push(tool.name);
    }
  }
  return { loaded, overBudget };
}

/**
 * Arranges a step's tools: built-in tools, then ToolSearch with the index, then the loaded
 * deferrable tools in load order. When tool search is inactive, ToolSearch is left out and every
 * tool is sent as before.
 */
export function planToolSearch(input: {
  readonly tools: readonly ModelToolContract[];
  readonly toolSearch: ModelToolContract | undefined;
  readonly contextWindow: number | undefined;
  readonly loadedOrder: readonly string[];
  /** Tools marked always loaded (specs/mcp-always-loaded-tools.md). */
  readonly alwaysLoad?: ReadonlySet<string>;
  /** Step offered the whole tool set: the specialised built-in families are deferrable too. */
  readonly specialisedBuiltIns?: boolean;
}): ToolSearchPlan {
  const options = { specialisedBuiltIns: input.specialisedBuiltIns === true };
  const withoutSearch = input.tools.filter((tool) => tool.name !== TOOL_SEARCH_TOOL_NAME);
  const deferrable = withoutSearch.filter((tool) => isDeferrableToolName(tool.name, options));
  if (!input.toolSearch || !isToolSearchActive(deferrable, input.contextWindow)) {
    return { active: false, tools: withoutSearch, deferrable, alwaysLoaded: [], alwaysLoadOverBudget: [] };
  }
  const always = input.alwaysLoad && input.alwaysLoad.size > 0
    ? selectAlwaysLoadedTools(deferrable, input.alwaysLoad, input.contextWindow)
    : { loaded: [], overBudget: [] };
  const alwaysNames = new Set(always.loaded.map((tool) => tool.name));
  const byName = new Map(deferrable.map((tool) => [tool.name, tool]));
  const loaded = input.loadedOrder
    .filter((name) => !alwaysNames.has(name))
    .map((name) => byName.get(name))
    .filter((tool): tool is ModelToolContract => tool !== undefined);
  const core = withoutSearch.filter((tool) => !isDeferrableToolName(tool.name, options));
  return {
    active: true,
    tools: [
      ...core,
      {
        ...input.toolSearch,
        description: buildToolSearchDescription(input.toolSearch.description, deferrable),
      },
      ...always.loaded,
      ...loaded,
    ],
    deferrable,
    alwaysLoaded: [...alwaysNames],
    alwaysLoadOverBudget: always.overBudget,
  };
}
