// ============================================================
// Visual workflow graphs (specs/visual-workflow-editor.md)
// ============================================================
// Synthetic preview: a dry walk of the compiled semantics. Nothing runs. Pure.

import {
  REFERENCE_PATTERN,
  topologicalOrder,
  visualWorkflowGuardrailSummary,
  visualWorkflowGuardrailViolations,
  validateVisualWorkflowGraph,
  VisualWorkflowGraphInvalidError,
  type VisualWorkflowGraph,
  type VisualWorkflowGraphNodeKind,
} from "./graph.js";

export interface VisualWorkflowGraphPreviewInput {
  /** Synthetic run arguments shown in the rendered prompts. */
  args?: Readonly<Record<string, string>>;
  /** Synthetic success per agent or command step; a missing entry counts as success. */
  outcomes?: Readonly<Record<string, boolean>>;
  /**
   * Sample summaries per agent or command step, as later steps and guardrails would read them. A
   * missing entry uses a placeholder. Guardrails are never given an outcome: they check this text.
   */
  summaries?: Readonly<Record<string, string>>;
}

export interface VisualWorkflowGraphPreviewStep {
  nodeId: string;
  kind: VisualWorkflowGraphNodeKind;
  title: string;
  runs: boolean;
  /** Agent steps that run: the prompt as the subagent would receive it, with synthetic values. */
  prompt?: string;
  /** Command steps that run: the program and arguments. */
  command?: string;
  /** Gate steps that run: what the person is asked to release (the preview treats it as released). */
  release?: string;
  /** Steps that run: whether the synthetic result counts as success; decisions: the answer. */
  ok?: boolean;
  /** Guardrails that run: the checked text, the broken rules (empty when it passes) and the summary. */
  checked?: string;
  violations?: string[];
  summary?: string;
}

/**
 * A dry walk of the compiled semantics with synthetic inputs: nothing runs, no model is asked and
 * no command starts. It shows which steps a run with these outcomes would reach, in run order.
 */
export function previewVisualWorkflowGraph(
  graph: VisualWorkflowGraph,
  input: VisualWorkflowGraphPreviewInput = {},
): VisualWorkflowGraphPreviewStep[] {
  const issues = validateVisualWorkflowGraph(graph);
  if (issues.length > 0) throw new VisualWorkflowGraphInvalidError(issues);
  const order = topologicalOrder(graph.nodes, graph.edges);
  const byId = new Map(graph.nodes.map((node) => [node.id, node]));
  const incoming = new Set(graph.edges.map((edge) => edge.to));
  const reached = new Map(order.map((id) => [id, !incoming.has(id)]));
  const results = new Map<string, { ok: boolean; summary: string }>();
  const steps: VisualWorkflowGraphPreviewStep[] = [];
  const follow = (id: string, when?: "yes" | "no"): void => {
    for (const edge of graph.edges) if (edge.from === id && edge.when === when) reached.set(edge.to, true);
  };

  for (const id of order) {
    const node = byId.get(id)!;
    if (reached.get(id) !== true) {
      steps.push({ nodeId: id, kind: node.kind, title: node.title, runs: false });
      continue;
    }
    if (node.kind === "branch") {
      const ok = results.get(node.source)?.ok === true;
      steps.push({ nodeId: id, kind: node.kind, title: node.title, runs: true, ok });
      follow(id, ok ? "yes" : "no");
      continue;
    }
    const resolve = (text: string): string =>
      text.replace(REFERENCE_PATTERN, (_text, kind: string, name: string) =>
        kind === "steps"
          ? (results.get(name)?.summary ?? "(this step did not run)")
          : (input.args?.[name] ?? ""),
      );
    if (node.kind === "guardrail") {
      const checked = resolve(node.input);
      const violations = visualWorkflowGuardrailViolations(node, checked);
      const ok = violations.length === 0;
      const summary = visualWorkflowGuardrailSummary(violations);
      results.set(id, { ok, summary });
      steps.push({ nodeId: id, kind: node.kind, title: node.title, runs: true, ok, checked, violations, summary });
      follow(id, ok ? "yes" : "no");
      continue;
    }
    if (node.kind === "gate") {
      results.set(id, { ok: true, summary: "released" });
      steps.push({ nodeId: id, kind: node.kind, title: node.title, runs: true, ok: true, release: resolve(node.summary) });
      follow(id);
      continue;
    }
    const ok = input.outcomes?.[id] ?? true;
    results.set(id, {
      ok,
      summary: input.summaries?.[id] ?? `[synthetic ${ok ? "success" : "failure"} of "${node.title}"]`,
    });
    if (node.kind === "agent") {
      const prompt = resolve(node.prompt);
      steps.push({ nodeId: id, kind: node.kind, title: node.title, runs: true, ok, prompt });
    } else {
      steps.push({
        nodeId: id,
        kind: node.kind,
        title: node.title,
        runs: true,
        ok,
        command: [node.command, ...node.args].join(" "),
      });
    }
    follow(id);
  }
  return steps;
}
