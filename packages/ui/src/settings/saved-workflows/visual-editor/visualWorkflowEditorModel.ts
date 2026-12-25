// Pure editing helpers for the visual workflow editor (specs/visual-workflow-editor.md). The graph
// is the only state; React Flow nodes and edges are derived from it on every render.
import {
  isVisualWorkflowChoiceNode,
  type VisualWorkflowGraph,
  type VisualWorkflowGraphEdge,
  type VisualWorkflowGraphNode,
  type VisualWorkflowGraphNodeKind,
} from "@orvlet/shared";

export const TID_VISUAL_WORKFLOW_EDITOR = "visual-workflow-editor";
export const TID_VISUAL_WORKFLOW_ISSUES = "visual-workflow-issues";
export const TID_VISUAL_WORKFLOW_PREVIEW = "visual-workflow-preview";
export const TID_VISUAL_WORKFLOW_SAVE = "visual-workflow-save";
export const TID_VISUAL_WORKFLOW_DISCARD = "visual-workflow-discard";
export const TID_VISUAL_WORKFLOW_CHECK = "visual-workflow-check";
export const TID_VISUAL_WORKFLOW_VERSIONS = "visual-workflow-versions";

/** Same rule as saved-workflow names in @orvlet/contracts (`isValidSavedWorkflowName`). */
const SAVED_WORKFLOW_NAME_PATTERN = /^[A-Za-z0-9_.-]+$/;
export function isValidVisualWorkflowName(name: string): boolean {
  return name.length > 0 && name.length <= 64 && SAVED_WORKFLOW_NAME_PATTERN.test(name);
}

export function emptyVisualWorkflowGraph(): VisualWorkflowGraph {
  return { version: 1, nodes: [], edges: [] };
}

function nextId(prefix: string, taken: ReadonlySet<string>): string {
  for (let index = 1; ; index += 1) {
    const id = `${prefix}${index}`;
    if (!taken.has(id)) return id;
  }
}

/** Adds a step below the lowest one, with a unique id and (for subagents) a unique actor name. */
export function addVisualWorkflowNode(
  graph: VisualWorkflowGraph,
  kind: VisualWorkflowGraphNodeKind,
): { graph: VisualWorkflowGraph; nodeId: string } {
  const ids = new Set(graph.nodes.map((node) => node.id));
  const y = graph.nodes.reduce((max, node) => Math.max(max, node.position.y + 140), 0);
  const position = { x: 0, y };
  let node: VisualWorkflowGraphNode;
  if (kind === "agent") {
    const id = nextId("step", ids);
    const actors = new Set(
      graph.nodes.flatMap((candidate) => (candidate.kind === "agent" ? [candidate.actor] : [])),
    );
    node = {
      id,
      kind,
      title: "New subagent step",
      position,
      actor: nextId("worker-", actors),
      role: "",
      prompt: "",
    };
  } else if (kind === "command") {
    const id = nextId("command", ids);
    node = { id, kind, title: "New command step", position, command: "", args: [] };
  } else if (kind === "gate") {
    // Holds the latest subagent's result until a person releases it (specs/workflow-approval-gates.md).
    const id = nextId("gate", ids);
    const held = [...graph.nodes].reverse().find((candidate) => candidate.kind === "agent");
    node = {
      id,
      kind,
      title: "Human release",
      position,
      summary: held === undefined ? "" : `Release this result to the next steps?\n\n{{steps.${held.id}}}`,
    };
  } else if (kind === "guardrail") {
    // Checks the latest subagent's result by default, since output guardrails are the common case.
    const id = nextId("guardrail", ids);
    const checked = [...graph.nodes].reverse().find((candidate) => candidate.kind === "agent");
    node = {
      id,
      kind,
      title: "New guardrail",
      position,
      input: checked === undefined ? "" : `{{steps.${checked.id}}}`,
      blockedTerms: [],
      requiredTerms: [],
    };
  } else {
    const id = nextId("decision", ids);
    const source = [...graph.nodes].reverse().find((candidate) => candidate.kind !== "branch");
    node = { id, kind, title: "New decision", position, source: source?.id ?? "" };
  }
  return { graph: { ...graph, nodes: [...graph.nodes, node] }, nodeId: node.id };
}

export function removeVisualWorkflowNode(graph: VisualWorkflowGraph, nodeId: string): VisualWorkflowGraph {
  return {
    ...graph,
    nodes: graph.nodes.filter((node) => node.id !== nodeId),
    edges: graph.edges.filter((edge) => edge.from !== nodeId && edge.to !== nodeId),
  };
}

export function updateVisualWorkflowNode(
  graph: VisualWorkflowGraph,
  nodeId: string,
  patch: Partial<VisualWorkflowGraphNode>,
): VisualWorkflowGraph {
  return {
    ...graph,
    nodes: graph.nodes.map((node) =>
      node.id === nodeId ? ({ ...node, ...patch, id: node.id, kind: node.kind } as VisualWorkflowGraphNode) : node,
    ),
  };
}

export function moveVisualWorkflowNode(
  graph: VisualWorkflowGraph,
  nodeId: string,
  position: { x: number; y: number },
): VisualWorkflowGraph {
  const rounded = { x: Math.round(position.x), y: Math.round(position.y) };
  return {
    ...graph,
    nodes: graph.nodes.map((node) => (node.id === nodeId ? { ...node, position: rounded } : node)),
  };
}

/**
 * Connects two steps. A connection leaving a decision or a guardrail is marked "yes" (a guardrail's
 * "pass") when it has no "yes" connection yet, otherwise "no" ("fail"). The connection is added even when it would create a loop:
 * validation reports the loop and blocks saving, so the user sees why.
 */
export function connectVisualWorkflowNodes(
  graph: VisualWorkflowGraph,
  from: string,
  to: string,
): VisualWorkflowGraph {
  const source = graph.nodes.find((node) => node.id === from);
  if (source === undefined || !graph.nodes.some((node) => node.id === to)) return graph;
  const when: VisualWorkflowGraphEdge["when"] =
    isVisualWorkflowChoiceNode(source)
      ? graph.edges.some((edge) => edge.from === from && edge.when === "yes")
        ? "no"
        : "yes"
      : undefined;
  if (graph.edges.some((edge) => edge.from === from && edge.to === to && edge.when === when)) return graph;
  const id = nextId("e", new Set(graph.edges.map((edge) => edge.id)));
  return {
    ...graph,
    edges: [...graph.edges, { id, from, to, ...(when === undefined ? {} : { when }) }],
  };
}

export function removeVisualWorkflowEdge(graph: VisualWorkflowGraph, edgeId: string): VisualWorkflowGraph {
  return { ...graph, edges: graph.edges.filter((edge) => edge.id !== edgeId) };
}

export function setVisualWorkflowEdgeLabel(
  graph: VisualWorkflowGraph,
  edgeId: string,
  when: "yes" | "no",
): VisualWorkflowGraph {
  return {
    ...graph,
    edges: graph.edges.map((edge) => (edge.id === edgeId ? { ...edge, when } : edge)),
  };
}

/** Comma- or newline-separated list → trimmed names; empty input means "keep the task's tools". */
export function parseToolList(text: string): string[] | undefined {
  if (text.trim() === "") return undefined;
  if (text.trim() === "none") return [];
  return text
    .split(/[,\n]/)
    .map((tool) => tool.trim())
    .filter((tool) => tool.length > 0);
}

export function formatToolList(tools: readonly string[] | undefined): string {
  if (tools === undefined) return "";
  return tools.length === 0 ? "none" : tools.join(", ");
}

/** Guardrail terms are entered one per line; blank lines are ignored, other lines kept verbatim. */
export function parseTermLines(text: string): string[] {
  return text.split("\n").filter((line) => line.trim().length > 0);
}

/** Empty input removes the length limit; anything else must be a positive whole number. */
export function parseMaxCharacters(text: string): number | undefined | null {
  const trimmed = text.trim();
  if (trimmed === "") return undefined;
  if (!/^[0-9]+$/u.test(trimmed)) return null;
  const value = Number(trimmed);
  return value > 0 && value <= 1_000_000 ? value : null;
}

/** Arguments are entered one per line; each line is one argument (no shell splitting). */
export function parseArgumentLines(text: string): string[] {
  return text.split("\n").filter((line) => line.length > 0);
}

export function sameVisualWorkflowGraph(left: VisualWorkflowGraph, right: VisualWorkflowGraph): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}
