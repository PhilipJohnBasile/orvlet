import { PHONE_LOCAL_REFUSED_TOOL_NAMES } from "@orvlet/shared/phone-control";
import {
  AMEND_WORKFLOW_TOOL_NAME,
  CREATE_WORKFLOW_TOOL_NAME,
  ESCALATE_TOOL_NAME,
  SUBMIT_RESULT_TOOL_NAME,
  RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
  RESPOND_TO_COORDINATOR_TOOL_NAME,
  RESUME_WORKFLOW_RUN_TOOL_NAME,
  SAVE_WORKFLOW_TOOL_NAME,
} from "@orvlet/contracts";
import { EXPLORE_AGENT_ALLOWED_TOOLS } from "../../subagent/explore-tools.js";
import type { AgentRuntimeConfig } from "../types.js";
import { normalizeToolNameAlias } from "../../tool/tool-visibility.js";

const EXPLORE_AGENT_ALLOWED_TOOL_SET = new Set<string>(EXPLORE_AGENT_ALLOWED_TOOLS);

/**
 * Additional non-registered tools when a workflow child runs.
 *
 * The root cause: workflow children (`/workflow`, `/expert`, and script workflow agents) are forced
 * yolo; interaction only mirrors into the subagent path to the parent through `runtime/methods/subagent.ts` (which is
 * the only access point for `mirrorSubagentToolEvent`). CreateWorkflow declares alwaysAsk, so a compiled
 * script would send the child to the parent interface as an unseen confirmation request, timing out waiting for approval. Not registering the tool directly
 * gives the child a clean "tools are not available" error instead of an invisible hang.
 *
 * The long-term solution is to mirror workflow child interaction events to the parent session and process them as the execution engine lands
 */
const WORKFLOW_CHILD_DISALLOWED_TOOLS = [
  CREATE_WORKFLOW_TOOL_NAME,
  // AmendWorkflow has the same alwaysAsk gate as CreateWorkflow and the same embedding layout, so it is listed for the same reason.
  AMEND_WORKFLOW_TOOL_NAME,
  // SaveWorkflow is the **same**: it also declares alwaysAsk, so in a child it also sends one
  // the parent interface does not see confirmation requests and hangs until timeout. ListSavedWorkflows is not in the list — it is excluded because there is no window to shoot
  // read-only queries do not apply (equivalent to the internal system in 2 runs).
  SAVE_WORKFLOW_TOOL_NAME,
  // **Structural prohibition** — child is not to be resumed. resumed = replay the whole script (complete nodes); unfinished
  // and the re-envoy, and CreateWorkflow opening anew, are the same capability class; even if the technical problem "without windows to shoot" disappears,
  // The package ( child resume or resurrect run) is still not open.
  RESUME_WORKFLOW_RUN_TOOL_NAME,
  // ResolveWorkflowQuestion and ResumeWorkflowRun are companion **structural disallowances**, but there is another one unchanged:
  // The escalation question means the question is answered by the actor—the party that creates this workflow.
  // Letting a child answer is equivalent to 'giving judgment back to the actor among those who can change that door.'
  // convincing each other — the one also locked inside the door is the most unqualified actor.
  //
  // and bootstrap of `ACTOR_DISALLOWED_TOOLS` **intentionally repeats** (CreateWorkflow has the same duplicate lines
  // For example, that part reduces the driver-side persona tool; this covers all workflows for taskType.
  // child, not driver-dependent—remember to write.
  RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
] as const;

/**
 * The final list of tools disabled at runtime: the turn-level `toolDisallowlist` overlaid with the taskType structural prohibition.
 * Put them here rather than at every child runtime build site because there are two build sites
 * (`workflow-facade.ts` and `script-workflow-child-runtime.ts`), so the two lists must be moved together.
 */
export function resolveRuntimeDisallowedTools(
  config: AgentRuntimeConfig,
): readonly string[] | undefined {
  // A phone-local conversation offers no web or cross-chat tools (row 1706).
  const phoneLocal = config.phoneControl?.localOnly === true;
  if (config.taskType !== "workflow_child" && !phoneLocal) return config.toolDisallowlist;

  const disallowed = new Set(config.toolDisallowlist ?? []);
  if (config.taskType === "workflow_child") for (const toolName of WORKFLOW_CHILD_DISALLOWED_TOOLS) disallowed.add(toolName);
  if (phoneLocal) for (const toolName of PHONE_LOCAL_REFUSED_TOOL_NAMES) disallowed.add(toolName);
  return [...disallowed];
}

/**
 * Dynamic work flowing gray door registerBuiltInTools The value.
 * **The absence is open**: TUI, headless `-p` and workflow_child Not to write this field, they must keep the full tool surface;
 * Only accredited Host created by protocol session It will be clearly written false. fail-closed The lack of value in the contract service
 * appRuntimePreferences, Not on this level.
 *
 * The reason and resolveRuntimeDisallowedTools The same is received here rather than written in the call point: the registration page has**Two of**The entrance
 * (helpers/runtime-tools.ts The first installation, methods/embedded-search-branch.ts refreshing the branch),
 * The two pieces of each writing must be moved once and then flow once — it is a new piece that has lost this field, so
 * "The absence is open,” adding ten tools back to the registration, and the model in the session closed by gray is still switched ListSavedWorkflows.
 */
export function resolveRuntimeDynamicWorkflowToolsIncluded(config: AgentRuntimeConfig): boolean {
  return config.dynamicWorkflowEnabled !== false;
}

export function resolveBuiltInToolAllowlist(
  config: AgentRuntimeConfig,
): readonly string[] | undefined {
  const normalizedAllowlist = normalizeBuiltInToolAllowlist(config.toolAllowlist);

  if (config.toolset !== "explore") {
    return appendChildControlTool(config, normalizedAllowlist);
  }

  if (!normalizedAllowlist) {
    return appendChildControlTool(config, EXPLORE_AGENT_ALLOWED_TOOLS);
  }

  return appendChildControlTool(
    config,
    normalizedAllowlist.filter((toolName) => EXPLORE_AGENT_ALLOWED_TOOL_SET.has(toolName)),
  );
}

function appendChildControlTool(
  config: AgentRuntimeConfig,
  allowlist: readonly string[] | undefined,
): readonly string[] | undefined {
  if (!allowlist) {
    return allowlist;
  }

  if (config.taskType === "subagent_child") {
    if (allowlist.includes(RESPOND_TO_COORDINATOR_TOOL_NAME)) {
      return allowlist;
    }
    // Explore will be runtime Request tools before registration child The control tool must be returned to the final result.
    return [...allowlist, RESPOND_TO_COORDINATOR_TOOL_NAME];
  }

  // A workflow actor with its own tool list (`agent(name, { tools })`, specs/dynamic-workflows.md
  // "Per-actor tool lists") keeps its control tools: they are still registered only by their own
  // gates (includeSubmitResult / includeEscalate, i.e. the ports being present).
  if (config.taskType === "workflow_child") {
    const missing = [SUBMIT_RESULT_TOOL_NAME, ESCALATE_TOOL_NAME].filter(
      (toolName) => !allowlist.includes(toolName),
    );
    return missing.length === 0 ? allowlist : [...allowlist, ...missing];
  }
  return allowlist;
}

function normalizeBuiltInToolAllowlist(
  allowlist: readonly string[] | undefined,
): readonly string[] | undefined {
  return allowlist?.map((toolName) => normalizeToolNameAlias(toolName));
}
