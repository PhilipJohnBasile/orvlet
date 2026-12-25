// ============================================================
// workflow actor tools (AgentRuntime tools)
// ============================================================
//
// The sub-agent's tool side must be registered with the child runtime; otherwise the real disk transcript cannot be written.
// The judge actor also gets a whole set of interactive tools. Two kinds of risk:
//   1. hanging: AskUserQuestion / EnterPlanMode in a headless child has no one to ask, so the turn never ends;
//   2. Overflow and transfer: CreateWorkflow lets the actor submit a new workflow; ReadSessionContext reads the parent session.
// This module is the missing piece: the driver-side runtime factory that builds AgentRuntime at startup.
//
// persona no-tools category: each actor gets the full work tool set minus the pruning list below;
// "The judge does not change the documents; ask the text to clarify"—this is the case for ordinary agents (Explore keeps Bash,
// I'll have to go read-only on the prompt.

import {
  ASK_USER_QUESTION_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  READ_SESSION_CONTEXT_TOOL_NAME,
  RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
  SUBMIT_OUTPUT_TOOL_NAME,
} from "@orvlet/contracts";

/** AgentRuntimeConfig tool is trimmed. */
interface WorkflowActorToolPolicy {
  toolDisallowlist: readonly string[];
  /**
   * The script's own list for this actor (`agent(name, { tools })`, specs/dynamic-workflows.md
   * "Per-actor tool lists"); the child runtime intersects it with the parent task's ceiling.
   */
  toolAllowlist?: readonly string[];
}

/**
 * Tools in the full set: the first three will block on a missing human (a headless child with no one to answer,
 * so the turn never ends; CreateWorkflow lets the actor submit to the workflow; ReadSessionContext reads the parent session.
 * The rest (Bash / Edit / Write / Searching / web) are retained as usual—the actor is meant to work.
 */
const ACTOR_DISALLOWED_TOOLS: readonly string[] = [
  ASK_USER_QUESTION_TOOL_NAME,
  ENTER_PLAN_MODE_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  "CreateWorkflow",
  // The modification entry point is the same as CreateWorkflow—same line, same root.
  "AmendWorkflow",
  READ_SESSION_CONTEXT_TOOL_NAME,
  // The sub-agent is not allowed to answer escalation questions.
  // Different from the root of the above: it is not hanging or not over-read, but **Identity** — the whole meaning of upgrading is to make judgment
  // to the one who creates this workflow; to the other actor To answer it, it is like to put it down in silence actor between
  // convincing each other. actor Questions used `escalate`(The answer belongs only to the main session.
  RESOLVE_WORKFLOW_QUESTION_TOOL_NAME,
  // Workflow actors return structured output through `submit_result`, not top-level turn `submit_output`.
  SUBMIT_OUTPUT_TOOL_NAME,
];

/**
 * workflow actor of AgentRuntime The tool configuration. pure function, for driver Side of runtime The factory starts
 * AgentRuntimeConfig: Not shrinking, only reducing interacting that will hang or overpower/The tool.
 *
 * Only covering the interior tools; MCP / plugin The filter of the tool remains to be processed during the production connection (the same factory seam).
 */
export function workflowActorToolPolicy(persona?: {
  tools?: readonly string[];
}): WorkflowActorToolPolicy {
  return {
    toolDisallowlist: ACTOR_DISALLOWED_TOOLS,
    ...(persona?.tools === undefined ? {} : { toolAllowlist: [...persona.tools] }),
  };
}
