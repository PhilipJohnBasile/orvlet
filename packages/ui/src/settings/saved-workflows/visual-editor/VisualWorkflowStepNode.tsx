// Canvas node of the visual workflow editor (specs/visual-workflow-editor.md).
import type { Node as FlowNode, NodeProps } from "@/lib/orvletFlow.js";
import type { VisualWorkflowGraph, VisualWorkflowGraphNode } from "@orvlet/shared";
import { Node, NodeContent, NodeDescription, NodeHeader, NodeTitle } from "@/components/ai-elements/node.js";
import { cn } from "@/components/lib/utils.js";

export interface StepNodeData extends Record<string, unknown> {
  title: string;
  kindLabel: string;
  detail: string;
  invalid: boolean;
  skippedInPreview: boolean;
}

function StepNode({ id, data }: NodeProps<FlowNode<StepNodeData>>) {
  return (
    <Node
      handles={{ target: true, source: true }}
      className={cn("w-56", data.invalid && "border-destructive", data.skippedInPreview && "opacity-50")}
      data-testid={`visual-workflow-node-${id}`}
    >
      <NodeHeader>
        <NodeTitle className="text-ui-base">{data.title}</NodeTitle>
        <NodeDescription className="text-ui-sm">{data.kindLabel}</NodeDescription>
      </NodeHeader>
      <NodeContent className="p-3 text-ui-sm text-foreground-subtle">{data.detail}</NodeContent>
    </Node>
  );
}

/** Stable across renders, as React Flow requires. */
export const VISUAL_WORKFLOW_NODE_TYPES = { step: StepNode };

/** The one-line summary a canvas node shows under its title. */
export function visualWorkflowNodeDetail(
  node: VisualWorkflowGraphNode,
  graph: VisualWorkflowGraph,
  t: (id: string, values?: Record<string, string | number>) => string,
): string {
  if (node.kind === "agent") return node.actor;
  if (node.kind === "command") return [node.command, ...node.args].join(" ");
  if (node.kind === "gate") return t("visualWorkflow.node.gate");
  if (node.kind === "branch") {
    return t("visualWorkflow.node.checks", {
      source: graph.nodes.find((candidate) => candidate.id === node.source)?.title ?? node.source,
    });
  }
  const rules = [
    ...(node.blockedTerms.length > 0
      ? [t("visualWorkflow.node.guardrail.blocked", { count: node.blockedTerms.length })]
      : []),
    ...(node.requiredTerms.length > 0
      ? [t("visualWorkflow.node.guardrail.required", { count: node.requiredTerms.length })]
      : []),
    ...(node.maxCharacters !== undefined ? [t("visualWorkflow.node.guardrail.limit", { limit: node.maxCharacters })] : []),
  ];
  return t("visualWorkflow.node.guardrail", {
    input: node.input,
    rules: rules.join(", ") || t("visualWorkflow.node.guardrail.none"),
  });
}
