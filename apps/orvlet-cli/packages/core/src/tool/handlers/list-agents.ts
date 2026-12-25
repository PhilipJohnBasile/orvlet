import {
  LIST_AGENTS_TOOL_NAME,
  ListAgentsInputJsonSchema,
  ListAgentsInputSchema,
  ListAgentsOutputJsonSchema,
  ListAgentsOutputSchema,
  type ListAgentsInput,
  type ListAgentsOutput,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

// Lists the subagents this task's runtime is tracking (specs/background-tasks.md,
// "Model-facing agent controls"). Read-only: it reads the runtime's own task registry.

const MAX_LIST_AGENTS_MODEL_BYTES = 64_000;
const MAX_LISTED_AGENTS = 200;

const LIST_AGENTS_PROVIDER_DESCRIPTION = [
  "",
  "- Lists the subagents you started in this task: running ones and finished ones the runtime still tracks",
  '- Each entry has agent_id, agent_type, description, status, background, started_at and, once finished, completed_at',
  '- Pass status: "running" to list only running agents',
  "- Use the agent_id with SendMessage to steer or resume an agent, TaskStop to stop it, or TaskOutput to read its result",
  "",
].join("\n");

const listAgentsHandler: ToolHandler = async (input, context) => {
  const parsed = ListAgentsInputSchema.parse(input ?? {}) as ListAgentsInput;
  const tasks = Object.values(context.runtimeTaskRegistry?.all() ?? {})
    .filter((task) => (task.type ?? task.taskType) === "local_agent")
    .filter((task) => parsed.status !== "running" || task.status === "running")
    .sort((left, right) => new Date(left.startedAt).getTime() - new Date(right.startedAt).getTime())
    .slice(-MAX_LISTED_AGENTS);
  const output: ListAgentsOutput = {
    agents: tasks.map((task) => ({
      agent_id: task.agentId || task.taskId,
      agent_type: task.agentType,
      description: task.description,
      status: task.status,
      background: task.isBackgrounded === true,
      started_at: new Date(task.startedAt).toISOString(),
      ...(task.completedAt ? { completed_at: new Date(task.completedAt).toISOString() } : {}),
    })),
  };
  return output;
};

function formatListAgentsModelContent(output: unknown): string {
  const parsed = ListAgentsOutputSchema.parse(output);
  if (parsed.agents.length === 0) return "No subagents are being tracked in this task.";
  return JSON.stringify(parsed);
}

export const listAgentsToolEntry: ToolEntry = {
  capability: "List the subagents started in this task and their status",
  metadata: {
    name: LIST_AGENTS_TOOL_NAME,
    description: LIST_AGENTS_PROVIDER_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 5000,
    maxOutputBytes: MAX_LIST_AGENTS_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: listAgentsHandler,
  formatModelContent: formatListAgentsModelContent,
  inputSchema: ListAgentsInputJsonSchema,
  outputSchema: ListAgentsOutputJsonSchema,
  runtimeInputSchema: ListAgentsInputSchema,
  runtimeOutputSchema: ListAgentsOutputSchema,
  permission: {
    permission: "listAgents",
    reason: "ListAgents reads the subagents tracked by the current runtime",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_LIST_AGENTS_MODEL_BYTES,
    maxModelBytes: MAX_LIST_AGENTS_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: MAX_LIST_AGENTS_MODEL_BYTES,
      direction: "tail",
    },
  },
  timeout: {
    defaultMs: 5000,
    maxMs: 5000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "ListAgents was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
