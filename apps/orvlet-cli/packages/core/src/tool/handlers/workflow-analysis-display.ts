// ============================================================
// Workflow analysis → display - static analysis results to display / the only entry point of the result card
// ============================================================
//
// The display picture is made up of **three parts** of analysis projections: the causal map maps to nodes and edges, the control flow maps to stage vocabulary and stage sides, and the transition maps to
// Each stage's sub-agent card comes with the transition edges. If any piece is omitted, the diagram silently loses a layer -- the center starts directly
// of run The detail panel has no timeline and no sub-agent; the root start route only passes the causal map →
// The bounded display diagram appears only once here; the CreateWorkflow handler, the confirmation-window gate, and the direct start are the three places that call it,
// Nobody actually calls `boundCausalityGraph(...)`.

import {
  CREATE_WORKFLOW_TOOL_NAME,
  type CreateWorkflowCausalityGraph,
  type CreateWorkflowOutput,
  type ToolResultDisplayPayload,
} from "@orvlet/contracts";
import type { AnalyzeResult } from "@orvlet/dynamic-workflow";
import { createCreateWorkflowDisplay } from "../executor/result-display.js";
import { boundCausalityGraph } from "./create-workflow-graph-bounds.js";

/** Analysis results have a bounded display; the script is missing when even one site is not analyzed (compilation fails earlier than the causal graph). */
export function boundGraphOfAnalysis(
  analysis: AnalyzeResult,
): CreateWorkflowCausalityGraph | undefined {
  return analysis.causality === undefined
    ? undefined
    : boundCausalityGraph(analysis.causality, analysis.flow, analysis.handoff);
}

/**
 * Displays the analysis results of `create_workflow` (confirmation window, start-turn data). They are oriented to the model's `response`; the reader
 * sees none of this content -- the display item itself does not read it. AmendWorkflow sends its own tool name: the two start tools
 * share the same display kind.
 */
export function displayOfAnalysis(
  analysis: AnalyzeResult,
  toolName: string = CREATE_WORKFLOW_TOOL_NAME,
): ToolResultDisplayPayload | undefined {
  const causalityGraph = boundGraphOfAnalysis(analysis);
  return createCreateWorkflowDisplay(toolName, {
    diagnostics: analysis.diagnostics,
    ok: analysis.ok,
    response: "",
    ...(causalityGraph === undefined ? {} : { causalityGraph }),
  } satisfies CreateWorkflowOutput);
}
