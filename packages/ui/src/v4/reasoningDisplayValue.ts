// Reasoning display value for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only resolves
// the display mode; no pane state is written.
import { effectiveReasoningDisplay } from "@/v4/reasoningDisplay.js";

export interface ReasoningDisplayValueInput {
  transcriptView: Parameters<typeof effectiveReasoningDisplay>[0];
  taskReasoningDisplay: Parameters<typeof effectiveReasoningDisplay>[1];
}

export function resolveReasoningDisplayValue({ transcriptView, taskReasoningDisplay }: ReasoningDisplayValueInput) {
  const reasoningDisplay = effectiveReasoningDisplay(transcriptView, taskReasoningDisplay);
  return { reasoningDisplay };
}
