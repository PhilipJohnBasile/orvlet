// The rows an interactive answer qualification scores (specs/intelligent-answers.md, "Real-model
// qualification" and "Constrained card generation").
import { ANSWER_CARD_TOOL_NAME, answerCardFromToolInput, answerCardSource } from "@orvlet/shared/answer-card-tool";

/**
 * The text a scored row stands for: an assistant text row's text, or for a shown AnswerCard call
 * the `orvlet-ui` block the desktop draws from its input (specs/intelligent-answers.md, "Constrained
 * card generation"). Other rows are not part of the answer.
 */
export function answerRowText(row: Record<string, unknown>): string | null {
  if (row.kind === "assistantText") return String(row.text ?? "");
  if (row.kind !== "toolCall" || row.toolName !== ANSWER_CARD_TOOL_NAME || row.status !== "success") return null;
  const card = answerCardFromToolInput(row.input);
  return card ? `\`\`\`orvlet-ui\n${answerCardSource(card)}\n\`\`\`` : null;
}
