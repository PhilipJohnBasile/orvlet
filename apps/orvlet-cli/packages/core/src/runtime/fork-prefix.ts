// Forked subagents (specs/forked-subagents.md): the parent's agent-step request that made the Agent
// call is the prefix of every agent step of a fork child. The seed lives only in the requests;
// nothing here persists.
import { modelMessageContentToText, type ModelInputMessage, type ModelToolContract } from "@orvlet/contracts";
import { estimateMessageTokens } from "../compact/manual.js";
import { estimateToolSchemaTokens } from "../tool/deferred-tools.js";

/** One agent step's request of a task's main session, kept in memory for forks. */
export interface ForkStepSnapshot {
  readonly messages: readonly ModelInputMessage[];
  readonly tools?: readonly ModelToolContract[];
  readonly providerId: string;
  readonly modelId: string;
  /** Tool calls this request produced, recorded before each can start. */
  readonly toolCallIds: Set<string>;
  /** Provider-reported input tokens of this request, set when the step finishes. */
  reportedInputTokens?: number;
}

/** What a fork child starts from: the parent's request and its cache scope. */
export interface ForkPrefix {
  readonly snapshot: ForkStepSnapshot;
  /** The parent's prompt cache scope (shared only on keyed-partition providers). */
  readonly promptCacheScope: string;
}

/** Which parts of the parent's request the child's requests take (all in the shipped feature). */
export interface ForkPrefixParts {
  history: boolean;
  system: boolean;
  tools: boolean;
  /**
   * When true, omits extra child-only tool declarations so the wire `tools` array stays
   * byte-identical to the parent turn for KV prefix cache reuse while runtime gating still
   * enforces restricted tools (`specs/qwen-execution-hardening.md`).
   */
  preserveExactParentToolDeclarations?: boolean;
}

export const FORK_INSTRUCTIONS_HEADER =
  "You are now a forked subagent of the conversation above. Your own instructions as that subagent follow; the task you are given comes after them.";

export const FORK_UNAVAILABLE_TOOLS_PREFIX = "These tools are listed above but are not available to you:";

function leadingSystemCount(messages: readonly ModelInputMessage[]): number {
  let count = 0;
  while (count < messages.length && messages[count]!.role === "system") count += 1;
  return count;
}

/** The child's tools the parent's list lacks, in the child's order (appended after the parent's). */
function extraChildTools(
  parentTools: readonly ModelToolContract[] | undefined,
  childTools: readonly ModelToolContract[] | undefined,
): ModelToolContract[] {
  const parentNames = new Set((parentTools ?? []).map((tool) => tool.name));
  return (childTools ?? []).filter((tool) => !parentNames.has(tool.name));
}

/**
 * Tools a fork child may never run, however the nesting depth treats ordinary subagents
 * (specs/forked-subagents.md "3. The tool list"): the dispatch tools and the roster listing.
 * They stay in the child's tool list (the parent's prefix, then its own extras); the
 * offered-tools gate refuses their calls.
 */
export const FORK_GATED_TOOL_NAMES: ReadonlySet<string> = new Set([
  "Agent",
  "Task",
  "TeamDispatch",
  "ListAgents",
]);

/**
 * The listed tool names the child cannot use: the parent's names its own list lacks, and the
 * fork-gated dispatch tools wherever in the combined list they appear. The offered-tools gate
 * refuses them in the child (specs/forked-subagents.md "3. The tool list"); naming them saves
 * the model a wasted step.
 */
function unavailableToolNames(
  parentTools: readonly ModelToolContract[] | undefined,
  childTools: readonly ModelToolContract[] | undefined,
): string[] {
  const own = new Set((childTools ?? []).map((tool) => tool.name));
  const listed = [
    ...(parentTools ?? []).map((tool) => tool.name),
    ...extraChildTools(parentTools, childTools).map((tool) => tool.name),
  ];
  return listed.filter((name) => FORK_GATED_TOOL_NAMES.has(name) || !own.has(name));
}

/**
 * The request a fork child sends: the parent's system messages and conversation, then the child's
 * own system text as one user message (so its instructions still reach the model after the shared
 * prefix), then the child's own messages; and the parent's tool definitions followed by the
 * child's own extra tools.
 */
export function applyForkPrefix(
  request: { messages: ModelInputMessage[]; tools?: ModelToolContract[] },
  prefix: { messages: readonly ModelInputMessage[]; tools?: readonly ModelToolContract[] },
  parts: ForkPrefixParts,
): { messages: ModelInputMessage[]; tools?: ModelToolContract[] } {
  const childLead = leadingSystemCount(request.messages);
  const childSystem = request.messages.slice(0, childLead);
  const childRest = request.messages.slice(childLead);
  const parentLead = leadingSystemCount(prefix.messages);
  const parentSystem = prefix.messages.slice(0, parentLead);
  const parentHistory = prefix.messages.slice(parentLead);
  const childSystemText = childSystem.map((message) => modelMessageContentToText(message.content)).join("\n\n").trim();
  const system = parts.system ? [...parentSystem] : childSystem;
  const unavailable = parts.tools ? unavailableToolNames(prefix.tools, request.tools) : [];
  const instructionText = [
    childSystemText,
    unavailable.length > 0 ? `${FORK_UNAVAILABLE_TOOLS_PREFIX} ${unavailable.join(", ")}.` : "",
  ]
    .filter((part) => part.length > 0)
    .join("\n\n");
  const childInstructions: ModelInputMessage[] =
    parts.system && instructionText ? [{ role: "user", content: `${FORK_INSTRUCTIONS_HEADER}\n\n${instructionText}` }] : [];
  const messages = [...system, ...(parts.history ? parentHistory : []), ...childInstructions, ...childRest];
  const tools = parts.tools
    ? parts.preserveExactParentToolDeclarations
      ? [...(prefix.tools ?? [])]
      : [...(prefix.tools ?? []), ...extraChildTools(prefix.tools, request.tools)]
    : request.tools;
  return { messages, ...(tools === undefined ? {} : { tools }) };
}

/** Verifies that a forked child's wire tool declarations are byte-identical to its parent's prefix. */
export function hasByteIdenticalToolPrefix(
  parentTools: readonly ModelToolContract[] | undefined,
  childTools: readonly ModelToolContract[] | undefined,
): boolean {
  const parent = parentTools ?? [];
  const child = childTools ?? [];
  if (child.length < parent.length) return false;
  return JSON.stringify(child.slice(0, parent.length)) === JSON.stringify(parent);
}

/** The parts of the parent's request a fork child takes. */
export const FORK_PREFIX_PARTS: ForkPrefixParts = { history: true, system: true, tools: true };

/** A task's own main session: the only one whose requests a fork starts from. */
export function isForkableSession(runtime: { config: { taskType?: string } }): boolean {
  const taskType = runtime.config.taskType;
  return taskType !== "subagent_child" && taskType !== "workflow_child" && taskType !== "nested_workflow_child";
}

/** Above this share of the context window a fork child drops its seed (specs/forked-subagents.md "5."). */
export const FORK_PREFIX_MAX_WINDOW_SHARE = 0.85;

function toolTokens(tools: readonly ModelToolContract[] | undefined): number {
  return (tools ?? []).reduce((sum, tool) => sum + estimateToolSchemaTokens(tool), 0);
}

/** The seed's size: the parent's reported input tokens, or the runtime's estimators. */
export function forkSeedTokens(snapshot: ForkStepSnapshot): number {
  if (snapshot.reportedInputTokens !== undefined && snapshot.reportedInputTokens > 0) return snapshot.reportedInputTokens;
  return estimateMessageTokens(snapshot.messages) + toolTokens(snapshot.tools);
}

/**
 * A fork child's request size, counted as the runtime counts real requests: the child's own
 * provider usage once it has one (which already includes the seed), otherwise the seed plus the
 * child's own messages and extra tools.
 */
export function forkedRequestTokens(input: {
  snapshot: ForkStepSnapshot;
  childMessages: readonly ModelInputMessage[];
  childTools?: readonly ModelToolContract[];
  childProviderUsageTokens?: number;
}): number {
  if (input.childProviderUsageTokens !== undefined) return input.childProviderUsageTokens;
  return (
    forkSeedTokens(input.snapshot) +
    estimateMessageTokens(input.childMessages) +
    toolTokens(extraChildTools(input.snapshot.tools, input.childTools))
  );
}

/** Whether a fork child's request still leaves room in the model's context window. */
export function forkedRequestFits(tokens: number, contextWindow: number | undefined): boolean {
  if (!contextWindow || contextWindow <= 0) return true;
  return tokens <= contextWindow * FORK_PREFIX_MAX_WINDOW_SHARE;
}

export const FORK_WITHOUT_PARENT_NOTE =
  "Note: this forked subagent could not start from its parent's conversation, so it starts without it.";
