/**
 * CreateWorkflow The result card display The construction. from result-display.ts to dissolve ( 400 of discipline :
 * and workflow-observation-display.ts the family — by means of the tool, safeParse output schema,
 * display The length of independence.
 */

import {
  AMEND_WORKFLOW_TOOL_NAME,
  CREATE_WORKFLOW_DISPLAY_MAX_DIAGNOSTICS,
  CREATE_WORKFLOW_DISPLAY_MAX_MESSAGE_CHARS,
  CREATE_WORKFLOW_TOOL_NAME,
  CreateWorkflowOutputSchema,
  type ToolResultDisplayPayload,
} from "@orvlet/contracts";

/**
 * ⚠ This projecting field collection is**Colded**The ( contracts of schema The note explains why). gate The exclusive
 * facts — for example saved run source and screenshots — all go **tools to enter** the corridor, not up display.
 */
export function createCreateWorkflowDisplay(
  toolName: string,
  output: unknown,
): ToolResultDisplayPayload | undefined {
  // Both start tools share the same display kind: the picture, draft, and diagnostic card UI is implemented only once
  if (toolName !== CREATE_WORKFLOW_TOOL_NAME && toolName !== AMEND_WORKFLOW_TOOL_NAME) {
    return undefined;
  }
  const parsed = CreateWorkflowOutputSchema.safeParse(output);
  if (!parsed.success) return undefined;

  const { causalityGraph, diagnostics, ok } = parsed.data;
  // display did not pass the tool result budget: the number of diagnostics and the length of a single message must enter real-time events, and
  // persistence metadata is long-term independent, avoiding continuous/replayable type errors; the message extends to unlimited load.
  // causalityGraph output limit extension (boundCausalityGraph handler + output schema),
  // Directly communicated.
  const errorCount = diagnostics.length;
  const bounded = diagnostics
    .slice(0, CREATE_WORKFLOW_DISPLAY_MAX_DIAGNOSTICS)
    .map((diagnostic) => ({
      line: diagnostic.line,
      column: diagnostic.column,
      code: diagnostic.code,
      message: diagnostic.message.slice(0, CREATE_WORKFLOW_DISPLAY_MAX_MESSAGE_CHARS),
    }));
  const truncated = errorCount > bounded.length;

  return {
    kind: "create_workflow",
    ok,
    errorCount,
    diagnostics: bounded,
    ...(causalityGraph === undefined ? {} : { causalityGraph }),
    ...(truncated ? { truncated: true } : {}),
  };
}
