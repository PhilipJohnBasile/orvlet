// ============================================================
// Visual workflow graphs (specs/visual-workflow-editor.md)
// ============================================================
// A graph the Automations → Workflows editor draws is not a second workflow format. It compiles
// to an ordinary saved dynamic-workflow script (`.dwf.ts`) that the existing compiler, analyzer,
// confirmation and runtime handle like any other. The graph is embedded in that script as a
// trailing comment so the editor can open it again; a script whose body no longer equals the
// compilation of its embedded graph was edited by hand and is not read back as a graph.
//
// Pure functions only: no I/O, no runtime imports. The renderer, the Host and the tests share them.

import { guardrailNodeIssues } from "./guardrail.js";
import {
  COMMAND_PATTERN,
  isVisualWorkflowChoiceNode,
  NODE_ID_PATTERN,
  REFERENCE_PATTERN,
  VISUAL_WORKFLOW_MAX_NODES,
  VISUAL_WORKFLOW_MAX_TOOL_NAME,
  VISUAL_WORKFLOW_MAX_TOOLS,
  visualWorkflowNodeTemplateText,
  type VisualWorkflowGraph,
  type VisualWorkflowGraphEdge,
  type VisualWorkflowGraphIssue,
  type VisualWorkflowGraphNode,
  type VisualWorkflowGraphValidationOptions,
} from "./schema.js";

export * from "./guardrail.js";
export * from "./schema.js";

/** Every problem that keeps the graph from compiling, in a stable order. Empty means it compiles. */
export function validateVisualWorkflowGraph(
  graph: VisualWorkflowGraph,
  options: VisualWorkflowGraphValidationOptions = {},
): VisualWorkflowGraphIssue[] {
  const issues: VisualWorkflowGraphIssue[] = [];
  const push = (issue: VisualWorkflowGraphIssue): void => {
    issues.push(issue);
  };

  if (graph.nodes.length === 0) {
    push({ code: "empty_graph", message: "Add at least one step." });
    return issues;
  }
  if (graph.nodes.length > VISUAL_WORKFLOW_MAX_NODES) {
    push({
      code: "too_many_nodes",
      message: `A workflow can have at most ${VISUAL_WORKFLOW_MAX_NODES} steps.`,
    });
  }

  const byId = new Map<string, VisualWorkflowGraphNode>();
  const actors = new Map<string, string>();
  for (const node of graph.nodes) {
    if (!NODE_ID_PATTERN.test(node.id)) {
      push({
        code: "invalid_node_id",
        nodeId: node.id,
        message: `Step id "${node.id}" must start with a lowercase letter and use only a-z, 0-9, "-" or "_" (at most 32 characters).`,
      });
    }
    if (byId.has(node.id)) {
      push({ code: "duplicate_node_id", nodeId: node.id, message: `Two steps share the id "${node.id}".` });
    } else {
      byId.set(node.id, node);
    }
    if (node.title.trim() === "") {
      push({ code: "missing_title", nodeId: node.id, message: "Every step needs a title." });
    }
    if (node.kind === "agent") {
      const actor = node.actor.trim();
      if (actor === "") {
        push({ code: "missing_actor", nodeId: node.id, message: "Name the subagent that does this step." });
      } else if (actors.has(actor)) {
        push({
          code: "duplicate_actor",
          nodeId: node.id,
          message: `The subagent name "${actor}" is already used by step "${actors.get(actor)}". Subagent names must be unique.`,
        });
      } else {
        actors.set(actor, node.id);
      }
      if (node.prompt.trim() === "") {
        push({ code: "missing_prompt", nodeId: node.id, message: "Describe the task for this subagent." });
      }
      if (
        node.tools !== undefined &&
        (node.tools.length > VISUAL_WORKFLOW_MAX_TOOLS ||
          node.tools.some((tool) => tool.trim() === "" || tool.length > VISUAL_WORKFLOW_MAX_TOOL_NAME))
      ) {
        push({
          code: "invalid_tools",
          nodeId: node.id,
          message: `List at most ${VISUAL_WORKFLOW_MAX_TOOLS} non-empty tool names of at most ${VISUAL_WORKFLOW_MAX_TOOL_NAME} characters.`,
        });
      }
    } else if (node.kind === "gate") {
      if (node.summary.trim() === "") {
        push({ code: "missing_prompt", nodeId: node.id, message: "Describe what the person is asked to release." });
      }
    } else if (node.kind === "guardrail") {
      for (const issue of guardrailNodeIssues(node)) push(issue);
    } else if (node.kind === "command") {
      if (!COMMAND_PATTERN.test(node.command)) {
        push({
          code: "invalid_command",
          nodeId: node.id,
          message: "Enter one program name without spaces; put its arguments in the argument list.",
        });
      }
    }
  }

  const edgeIds = new Set<string>();
  const pairs = new Set<string>();
  const validEdges: VisualWorkflowGraphEdge[] = [];
  for (const edge of graph.edges) {
    if (edgeIds.has(edge.id)) {
      push({ code: "duplicate_edge_id", edgeId: edge.id, message: `Two connections share the id "${edge.id}".` });
    }
    edgeIds.add(edge.id);
    const from = byId.get(edge.from);
    const to = byId.get(edge.to);
    if (from === undefined || to === undefined) {
      push({
        code: "unknown_edge_endpoint",
        edgeId: edge.id,
        message: `A connection points to a step that does not exist ("${from === undefined ? edge.from : edge.to}").`,
      });
      continue;
    }
    if (edge.from === edge.to) {
      push({ code: "self_loop", edgeId: edge.id, nodeId: edge.from, message: "A step cannot connect to itself." });
      continue;
    }
    const pairKey = `${edge.from}\u0000${edge.to}\u0000${edge.when ?? ""}`;
    if (pairs.has(pairKey)) {
      push({ code: "duplicate_edge", edgeId: edge.id, message: "These two steps are already connected this way." });
      continue;
    }
    pairs.add(pairKey);
    if (isVisualWorkflowChoiceNode(from) && edge.when === undefined) {
      push({
        code: "branch_edge_without_label",
        edgeId: edge.id,
        nodeId: from.id,
        message:
          from.kind === "guardrail"
            ? `Mark the connection leaving the guardrail "${from.title}" as "pass" or "fail".`
            : `Mark the connection leaving "${from.title}" as "yes" or "no".`,
      });
    }
    if (!isVisualWorkflowChoiceNode(from) && edge.when !== undefined) {
      push({
        code: "label_on_plain_edge",
        edgeId: edge.id,
        nodeId: from.id,
        message: "Only connections leaving a decision or a guardrail can be marked yes/no or pass/fail.",
      });
    }
    validEdges.push(edge);
  }

  const cycle = findCycle(graph.nodes, validEdges);
  if (cycle !== undefined) {
    const titles = cycle.map((id) => byId.get(id)?.title || id);
    push({
      code: "cycle",
      nodeId: cycle[0],
      message: `These steps form a loop: ${titles.join(" → ")} → ${titles[0]}. Workflows run from top to bottom; remove one connection.`,
    });
    // Ancestry is meaningless with a cycle; the remaining reference checks would only add noise.
    return issues;
  }

  const ancestors = computeAncestors(graph.nodes, validEdges);
  const argNames = options.argNames === undefined ? undefined : new Set(options.argNames);
  for (const node of graph.nodes) {
    const upstream = ancestors.get(node.id) ?? new Set<string>();
    if (node.kind === "branch") {
      const source = byId.get(node.source);
      if (source === undefined) {
        push({
          code: "unknown_branch_source",
          nodeId: node.id,
          message: `The decision "${node.title}" checks a step that does not exist ("${node.source}").`,
        });
      } else if (source.kind === "branch") {
        push({
          code: "invalid_branch_source",
          nodeId: node.id,
          message: `The decision "${node.title}" must check a subagent, command or guardrail step, not another decision.`,
        });
      } else if (!upstream.has(source.id)) {
        push({
          code: "branch_source_not_upstream",
          nodeId: node.id,
          message: `The decision "${node.title}" checks "${source.title}", which does not run before it. Connect "${source.title}" above the decision.`,
        });
      }
      if (!validEdges.some((edge) => edge.from === node.id)) {
        push({
          code: "branch_without_outputs",
          nodeId: node.id,
          message: `Connect at least one step after the decision "${node.title}".`,
        });
      }
    }
    const templateText = visualWorkflowNodeTemplateText(node);
    if (templateText !== undefined) {
      for (const reference of promptReferences(templateText)) {
        if (reference.kind === "steps") {
          const target = byId.get(reference.name);
          if (target === undefined || target.kind === "branch") {
            push({
              code: "unknown_step_reference",
              nodeId: node.id,
              message: `"${reference.text}" in "${node.title}" does not name a subagent or command step.`,
            });
          } else if (!upstream.has(target.id)) {
            push({
              code: "step_reference_not_upstream",
              nodeId: node.id,
              message: `"${node.title}" uses the result of "${target.title}", which does not run before it.`,
            });
          }
        } else if (argNames !== undefined && !argNames.has(reference.name)) {
          push({
            code: "unknown_arg_reference",
            nodeId: node.id,
            message: `"${reference.text}" in "${node.title}" names an argument this workflow does not declare.`,
          });
        }
      }
    }
  }
  return issues;
}

interface PromptReference {
  kind: "steps" | "args";
  name: string;
  text: string;
}

function promptReferences(prompt: string): PromptReference[] {
  const references: PromptReference[] = [];
  for (const match of prompt.matchAll(REFERENCE_PATTERN)) {
    references.push({ kind: match[1] as "steps" | "args", name: match[2]!, text: match[0] });
  }
  return references;
}

/** One cycle as node ids in order, or undefined. Deterministic: nodes and edges in graph order. */
function findCycle(
  nodes: readonly VisualWorkflowGraphNode[],
  edges: readonly VisualWorkflowGraphEdge[],
): string[] | undefined {
  const outgoing = adjacency(nodes, edges);
  const state = new Map<string, "visiting" | "done">();
  const stack: string[] = [];
  const visit = (id: string): string[] | undefined => {
    state.set(id, "visiting");
    stack.push(id);
    for (const next of outgoing.get(id) ?? []) {
      const seen = state.get(next);
      if (seen === "visiting") return stack.slice(stack.indexOf(next));
      if (seen === undefined) {
        const found = visit(next);
        if (found !== undefined) return found;
      }
    }
    stack.pop();
    state.set(id, "done");
    return undefined;
  };
  for (const node of nodes) {
    if (state.has(node.id)) continue;
    const found = visit(node.id);
    if (found !== undefined) return found;
  }
  return undefined;
}

function adjacency(
  nodes: readonly VisualWorkflowGraphNode[],
  edges: readonly VisualWorkflowGraphEdge[],
): Map<string, string[]> {
  const outgoing = new Map<string, string[]>(nodes.map((node) => [node.id, []]));
  for (const edge of edges) outgoing.get(edge.from)?.push(edge.to);
  return outgoing;
}

function computeAncestors(
  nodes: readonly VisualWorkflowGraphNode[],
  edges: readonly VisualWorkflowGraphEdge[],
): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  for (const id of topologicalOrder(nodes, edges)) {
    const own = new Set<string>();
    for (const edge of edges) {
      if (edge.to !== id) continue;
      own.add(edge.from);
      for (const ancestor of result.get(edge.from) ?? []) own.add(ancestor);
    }
    result.set(id, own);
  }
  return result;
}

/**
 * Kahn's order with a stable tie-break (top to bottom, then left to right, then graph order), so
 * the same drawing always compiles to the same script.
 */
export function topologicalOrder(
  nodes: readonly VisualWorkflowGraphNode[],
  edges: readonly VisualWorkflowGraphEdge[],
): string[] {
  const rank = new Map(nodes.map((node, index) => [node.id, index]));
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const indegree = new Map(nodes.map((node) => [node.id, 0]));
  for (const edge of edges) indegree.set(edge.to, (indegree.get(edge.to) ?? 0) + 1);
  const outgoing = adjacency(nodes, edges);
  const compare = (a: string, b: string): number => {
    const left = byId.get(a)!;
    const right = byId.get(b)!;
    return (
      left.position.y - right.position.y ||
      left.position.x - right.position.x ||
      rank.get(a)! - rank.get(b)!
    );
  };
  const ready = nodes.filter((node) => indegree.get(node.id) === 0).map((node) => node.id);
  const order: string[] = [];
  while (ready.length > 0) {
    ready.sort(compare);
    const id = ready.shift()!;
    order.push(id);
    for (const next of outgoing.get(id) ?? []) {
      const remaining = indegree.get(next)! - 1;
      indegree.set(next, remaining);
      if (remaining === 0) ready.push(next);
    }
  }
  return order;
}

export class VisualWorkflowGraphInvalidError extends Error {
  constructor(readonly issues: readonly VisualWorkflowGraphIssue[]) {
    super(`The workflow graph is invalid: ${issues.map((issue) => issue.message).join(" ")}`);
    this.name = "VisualWorkflowGraphInvalidError";
  }
}
