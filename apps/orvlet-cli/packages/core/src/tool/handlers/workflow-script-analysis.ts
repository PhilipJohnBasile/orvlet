// ============================================================
// Workflow script analysis - Shared entrance of memory
// ============================================================
//
// approved gate Analyze the script before implementation handler After performing again, once approved call, so run twice
// TypeScript make a single slot memory according to the script original to make this pair folded into one compilation; intentionally not general cache —
// The only repeat that is worth overturning is that the group of close neighbors is called backwards.
//
// This module is because**Two of**The tool is now sharing it: CreateWorkflow To compile the script before running, SaveWorkflow
// The script must be compiled before storing, and must be the same checker — "Can survive but can’t run up” is the hardest thing to explain
// A way of breakdown.

import { analyzeWorkflowScript, type AnalyzeResult } from "@orvlet/dynamic-workflow";

let lastAnalysis: { script: string; result: AnalyzeResult } | null = null;

/** Compilate and analyze a part workflow Screenshots, nearby repeated calls in the memory tank. */
export function analyzeScript(script: string): AnalyzeResult {
  if (lastAnalysis?.script === script) return lastAnalysis.result;
  const result = analyzeWorkflowScript(script);
  lastAnalysis = { script, result };
  return result;
}
