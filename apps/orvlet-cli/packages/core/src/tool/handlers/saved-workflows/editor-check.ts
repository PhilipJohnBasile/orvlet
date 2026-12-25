// ============================================================
// Saved workflows - checking a script for the visual editor (specs/visual-workflow-editor.md)
// ============================================================
//
// The editor's "Check" and every editor save use the same analyzer, bounds and display as
// CreateWorkflow, SaveWorkflow and the run confirmation, so the graph the editor previews is the graph
// the user later confirms. Nothing here runs, saves or approves anything.

import type { ToolResultDisplayPayload } from "@orvlet/contracts";
import { displayOfAnalysis } from "../workflow-analysis-display.js";
import { analyzeScript } from "../workflow-script-analysis.js";

export interface SavedWorkflowScriptCheck {
  ok: boolean;
  /** The `create_workflow` display: bounded diagnostics and, when it compiles, the causality graph. */
  display: Extract<ToolResultDisplayPayload, { kind: "create_workflow" }>;
}

export function checkSavedWorkflowScript(script: string): SavedWorkflowScriptCheck {
  const analysis = analyzeScript(script);
  const display = displayOfAnalysis(analysis);
  if (display?.kind !== "create_workflow") {
    // displayOfAnalysis always yields this kind for a well-formed analysis; keep the failure visible.
    throw new Error("The workflow analysis did not produce a display.");
  }
  return { ok: analysis.ok, display };
}
