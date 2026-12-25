// Pure initial state of the Settings profile form (specs/agent-profiles.md): what an edit
// starts from, including the avatar glyph, so saving an edit never drops a field the form
// did not show. Kept out of the section component so it can be tested without rendering.
import type { AgentColor, AgentSummary, ModelSelection } from "@orvlet/shared";
import { encodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";

export const INHERIT_MODEL_VALUE = "inherit";
export const TOOL_OPTIONS = [
  "Read",
  "Grep",
  "Glob",
  "Bash",
  "Edit",
  "Write",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
] as const;
const TOOL_OPTION_SET = new Set<string>(TOOL_OPTIONS);

export interface SubagentFormInitialState {
  name: string;
  avatar: string;
  description: string;
  color: AgentColor;
  model: string;
  thoughtLevel?: string;
  injectAgentsMd: boolean;
  inheritAllTools: boolean;
  selectedTools: string[];
  preservedTools: string[];
  systemPrompt: string;
}

export function getKnownTools(values: readonly string[] | undefined): string[] {
  return values?.filter((tool) => TOOL_OPTION_SET.has(tool)) ?? [];
}

export function getPreservedTools(values: readonly string[] | undefined): string[] {
  return values?.filter((tool) => !TOOL_OPTION_SET.has(tool)) ?? [];
}

export function toSubagentModelValue(selection: ModelSelection | undefined): string {
  return selection
    ? encodeCustomModelValue(selection.providerId, selection.modelId)
    : INHERIT_MODEL_VALUE;
}

export function createSubagentFormInitialState(
  initial?: Pick<
    AgentSummary,
    | "name"
    | "avatar"
    | "description"
    | "color"
    | "modelSelection"
    | "generationDefaults"
    | "tools"
    | "systemPrompt"
    | "injectAgentsMd"
  >,
): SubagentFormInitialState {
  return {
    name: initial?.name ?? "",
    avatar: initial?.avatar ?? "",
    description: initial?.description ?? "",
    color: initial?.color ?? "yellow",
    model: toSubagentModelValue(initial?.modelSelection),
    thoughtLevel: initial?.modelSelection?.options?.reasoningLevel,
    injectAgentsMd: initial?.injectAgentsMd ?? true,
    inheritAllTools: initial?.tools === undefined || initial.tools.length === 0,
    selectedTools: getKnownTools(initial?.tools),
    preservedTools: getPreservedTools(initial?.tools),
    systemPrompt: initial?.systemPrompt ?? "",
  };
}

export function createSubagentFormInitialStateKey(initial?: AgentSummary): string {
  return JSON.stringify({
    id: initial?.id ?? null,
    ...createSubagentFormInitialState(initial),
    promptProfile: initial?.promptProfile ?? null,
    memory: initial?.memory ?? null,
    defaultPermissionMode: initial?.defaultPermissionMode ?? null,
    generationDefaults: initial?.generationDefaults ?? null,
  });
}
