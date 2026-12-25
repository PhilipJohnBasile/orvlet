// ============================================================
// Visual workflow graphs (specs/visual-workflow-editor.md)
// ============================================================
// The graph contract: limits, schemas, node and issue types. Pure.

import { z } from "zod";

export const VISUAL_WORKFLOW_VERSION = 1;
export const VISUAL_WORKFLOW_MAX_NODES = 100;
export const VISUAL_WORKFLOW_MAX_TOOLS = 64;
export const VISUAL_WORKFLOW_MAX_TOOL_NAME = 128;
export const VISUAL_WORKFLOW_MAX_GUARDRAIL_TERMS = 32;
export const VISUAL_WORKFLOW_MAX_GUARDRAIL_TERM = 200;
export const VISUAL_WORKFLOW_MAX_GUARDRAIL_CHARACTERS = 1_000_000;

/** Opening line of the embedded graph block at the end of a generated script. */
export const VISUAL_WORKFLOW_BLOCK_START = "/* orvlet-workflow-graph";
export const VISUAL_WORKFLOW_BLOCK_END = "*/";

export const NODE_ID_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
export const COMMAND_PATTERN = /^[^\s]+$/;
export const REFERENCE_PATTERN = /\{\{\s*(steps|args)\.([A-Za-z0-9_-]+)\s*\}\}/g;

const positionSchema = z.object({ x: z.number().finite(), y: z.number().finite() }).strict();

const agentNodeSchema = z
  .object({
    id: z.string(),
    kind: z.literal("agent"),
    title: z.string(),
    position: positionSchema,
    /** Subagent name: the identity the run, the trace and an amended run match on. */
    actor: z.string(),
    /** The subagent's role (its system prompt). */
    role: z.string(),
    /** The task. `{{steps.<id>}}` inserts an earlier step's summary, `{{args.<name>}}` a run argument. */
    prompt: z.string(),
    /** Allowlist of tool names; absent keeps the task's tools (specs/dynamic-workflows.md). */
    tools: z.array(z.string()).optional(),
  })
  .strict();

const commandNodeSchema = z
  .object({
    id: z.string(),
    kind: z.literal("command"),
    title: z.string(),
    position: positionSchema,
    /** Program name, run without a shell (world.run). */
    command: z.string(),
    args: z.array(z.string()),
    timeoutSeconds: z.number().int().positive().max(86_400).optional(),
  })
  .strict();

const branchNodeSchema = z
  .object({
    id: z.string(),
    kind: z.literal("branch"),
    title: z.string(),
    position: positionSchema,
    /** The earlier agent or command step whose success chooses the "yes" edges. */
    source: z.string(),
  })
  .strict();

/**
 * A custom guardrail: deterministic rules the user writes, checked against a text built from run
 * arguments and earlier step summaries. No model is asked. Its "yes" connections are taken when
 * every rule passes, its "no" connections when one fails.
 */
const guardrailNodeSchema = z
  .object({
    id: z.string(),
    kind: z.literal("guardrail"),
    title: z.string(),
    position: positionSchema,
    /** The checked text. `{{steps.<id>}}` and `{{args.<name>}}` are replaced as in a task. */
    input: z.string(),
    /** Fails when the text contains any of these. */
    blockedTerms: z.array(z.string()),
    /** Fails when the text lacks any of these. */
    requiredTerms: z.array(z.string()),
    /** Fails when the text is longer than this many UTF-16 code units. */
    maxCharacters: z.number().int().positive().max(VISUAL_WORKFLOW_MAX_GUARDRAIL_CHARACTERS).optional(),
    /** Terms match case-insensitively unless this is true. */
    caseSensitive: z.boolean().optional(),
  })
  .strict();

/**
 * A human release gate: the run stops here until a person releases the output (specs/workflow-approval-gates.md).
 * It compiles to `world.gate`, so an agent can neither approve nor skip it, and the steps after it never run
 * when the person declines.
 */
const gateNodeSchema = z
  .object({
    id: z.string(),
    kind: z.literal("gate"),
    title: z.string(),
    position: positionSchema,
    /** What the person is asked to release. `{{steps.<id>}}` inserts an earlier step's summary. */
    summary: z.string(),
  })
  .strict();

export const visualWorkflowGraphNodeSchema = z.discriminatedUnion("kind", [
  agentNodeSchema,
  commandNodeSchema,
  gateNodeSchema,
  branchNodeSchema,
  guardrailNodeSchema,
]);

export const visualWorkflowGraphEdgeSchema = z
  .object({
    id: z.string(),
    from: z.string(),
    to: z.string(),
    /** Required on edges leaving a branch node, absent on all others. */
    when: z.enum(["yes", "no"]).optional(),
  })
  .strict();

export const visualWorkflowGraphSchema = z
  .object({
    version: z.literal(VISUAL_WORKFLOW_VERSION),
    nodes: z.array(visualWorkflowGraphNodeSchema),
    edges: z.array(visualWorkflowGraphEdgeSchema),
  })
  .strict();

export type VisualWorkflowGraph = z.infer<typeof visualWorkflowGraphSchema>;
export type VisualWorkflowGraphNode = z.infer<typeof visualWorkflowGraphNodeSchema>;
export type VisualWorkflowGraphEdge = z.infer<typeof visualWorkflowGraphEdgeSchema>;
export type VisualWorkflowGraphNodeKind = VisualWorkflowGraphNode["kind"];
export type VisualWorkflowGuardrailNode = Extract<VisualWorkflowGraphNode, { kind: "guardrail" }>;

/** Decisions and guardrails choose between their "yes" and "no" connections. */
export function isVisualWorkflowChoiceNode(node: VisualWorkflowGraphNode): boolean {
  return node.kind === "branch" || node.kind === "guardrail";
}

/** The text whose `{{steps.x}}` / `{{args.x}}` references are resolved at run time, if any. */
export function visualWorkflowNodeTemplateText(node: VisualWorkflowGraphNode): string | undefined {
  return node.kind === "agent" ? node.prompt : node.kind === "guardrail" ? node.input : undefined;
}

export type VisualWorkflowGraphIssueCode =
  | "empty_graph"
  | "too_many_nodes"
  | "invalid_node_id"
  | "duplicate_node_id"
  | "missing_title"
  | "missing_actor"
  | "duplicate_actor"
  | "missing_prompt"
  | "invalid_tools"
  | "invalid_command"
  | "duplicate_edge_id"
  | "unknown_edge_endpoint"
  | "self_loop"
  | "duplicate_edge"
  | "cycle"
  | "branch_edge_without_label"
  | "label_on_plain_edge"
  | "branch_without_outputs"
  | "unknown_branch_source"
  | "invalid_branch_source"
  | "branch_source_not_upstream"
  | "unknown_step_reference"
  | "step_reference_not_upstream"
  | "unknown_arg_reference"
  | "missing_guardrail_input"
  | "guardrail_without_rules"
  | "invalid_guardrail_terms";

export interface VisualWorkflowGraphIssue {
  code: VisualWorkflowGraphIssueCode;
  message: string;
  nodeId?: string;
  edgeId?: string;
}

export interface VisualWorkflowGraphValidationOptions {
  /** Declared run argument names; `{{args.x}}` must name one of them. */
  argNames?: readonly string[];
}
