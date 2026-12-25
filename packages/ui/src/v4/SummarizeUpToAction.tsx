// "Summarize up to here" in a user message's action bar (specs/partial-compaction.md). The pane that
// owns the task provides the command; rows only ask for it.
import { createContext, useContext, useState } from "react";
import { FoldVerticalIcon } from "lucide-react";
import type { ConversationRowTarget, UserInputRow } from "@orvlet/shared/orvlet-protocol-v4";
import { MessageAction } from "@/components/ai-elements/message.js";

export interface SummarizeUpToContextValue {
  /** False while the task runs or for the first message of the conversation. */
  canSummarizeUpTo: (row: UserInputRow) => boolean;
  summarizeUpTo: (target: ConversationRowTarget) => Promise<void>;
}

export const SummarizeUpToContext = createContext<SummarizeUpToContextValue | null>(null);

export const SUMMARIZE_UP_TO_LABEL = "Summarize up to here";

export function SummarizeUpToAction({ row }: { row: UserInputRow }) {
  const context = useContext(SummarizeUpToContext);
  const [pending, setPending] = useState(false);
  if (!context || row.origin !== "realUser" || !row.entityId || !context.canSummarizeUpTo(row)) return null;
  const entityId = row.entityId;
  return (
    <MessageAction
      label={SUMMARIZE_UP_TO_LABEL}
      tooltip="Summarize everything before this message to free context; this message and later ones stay as they are"
      data-testid={`v4-summarize-up-to-${row.rowId}`}
      aria-busy={pending || undefined}
      disabled={pending}
      onClick={() => {
        setPending(true);
        void context.summarizeUpTo({ rowId: row.rowId, entityId }).finally(() => setPending(false));
      }}
    >
      <FoldVerticalIcon className="size-3.5" aria-hidden="true" />
    </MessageAction>
  );
}

const compactTokenFormat = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });

/** "42,000 → 6,000 tokens (36,000 saved)" for a finished compaction that reported both counts. */
export function compactionSavedText(marker: { status: string; tokensBefore?: number; tokensAfter?: number }): string | null {
  const { tokensBefore, tokensAfter } = marker;
  if (marker.status !== "success" || tokensBefore === undefined || tokensAfter === undefined) return null;
  const saved = tokensBefore - tokensAfter;
  const counts = `${compactTokenFormat.format(tokensBefore)} → ${compactTokenFormat.format(tokensAfter)} tokens`;
  return saved > 0 ? `${counts} (${compactTokenFormat.format(saved)} saved)` : counts;
}
