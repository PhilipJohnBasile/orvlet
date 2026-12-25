// Attached file budget (specs/model-context-compaction.md, "Attached file budget"). Pure: slices
// inline text attachments of one message to equal shares of the user's token budget, keeping the
// first and last lines and naming the omitted range so the model can read it on demand.

import type { ResolvedTurnAttachment } from "../types.js";

export const ATTACHMENT_TOKEN_BUDGET_MIN = 500;
export const ATTACHMENT_TOKEN_BUDGET_MAX = 200_000;
const CHARS_PER_TOKEN = 4;
const HEAD_SHARE = 0.7;

function estimateTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

function isBudgetedText(attachment: ResolvedTurnAttachment): boolean {
  return (
    attachment.contentBlock.type === "text" &&
    attachment.metadata.storageKind === "inline" &&
    attachment.metadata.preview !== undefined
  );
}

/** Keeps whole first and last lines within `tokens`; returns the text unchanged when it fits. */
export function sliceTextToTokenBudget(
  text: string,
  tokens: number,
  label: string,
  firstLineNumber = 1,
): { text: string; sliced: boolean } {
  if (estimateTokens(text) <= tokens) return { text, sliced: false };
  const lines = text.split("\n");
  const headLimit = Math.floor(tokens * HEAD_SHARE) * CHARS_PER_TOKEN;
  const tailLimit = Math.floor(tokens * (1 - HEAD_SHARE)) * CHARS_PER_TOKEN;
  let head = 0;
  let used = 0;
  while (head < lines.length && used + lines[head]!.length + 1 <= headLimit) {
    used += lines[head]!.length + 1;
    head += 1;
  }
  let tail = 0;
  used = 0;
  while (tail < lines.length - head && used + lines[lines.length - 1 - tail]!.length + 1 <= tailLimit) {
    used += lines[lines.length - 1 - tail]!.length + 1;
    tail += 1;
  }
  const omittedStart = firstLineNumber + head;
  const omittedEnd = firstLineNumber + lines.length - tail - 1;
  if (omittedEnd < omittedStart) return { text, sliced: false };
  const marker = `[… lines ${omittedStart}–${omittedEnd} of ${label} omitted to fit the attached-file budget (${tokens} tokens). Read the file with offset ${omittedStart} and limit ${omittedEnd - omittedStart + 1} to see them. …]`;
  return {
    text: [...lines.slice(0, head), marker, ...lines.slice(lines.length - tail)].join("\n"),
    sliced: true,
  };
}

/** Applies the per-message budget to a message's resolved attachments (new objects; input unchanged). */
export function applyAttachmentTokenBudget(
  attachments: readonly ResolvedTurnAttachment[],
  budget: number | undefined,
): ResolvedTurnAttachment[] {
  if (budget === undefined || !Number.isFinite(budget) || budget <= 0) return [...attachments];
  const budgeted = attachments.filter(isBudgetedText);
  if (budgeted.length === 0) return [...attachments];
  const share = Math.max(1, Math.floor(budget / budgeted.length));
  return attachments.map((attachment) => {
    if (!isBudgetedText(attachment) || attachment.contentBlock.type !== "text") return attachment;
    const preview = attachment.metadata.preview!;
    const label = attachment.filename ?? attachment.url ?? "the attachment";
    const result = sliceTextToTokenBudget(attachment.contentBlock.text, share, label, preview.startLine ?? 1);
    if (!result.sliced) return attachment;
    return {
      ...attachment,
      contentBlock: { ...attachment.contentBlock, text: result.text },
      metadata: {
        ...attachment.metadata,
        preview: { ...preview, text: result.text, truncated: true },
        recoverability: "preview_only",
      },
    };
  });
}
