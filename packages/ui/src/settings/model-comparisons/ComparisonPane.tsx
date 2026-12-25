import { useState } from "react";
import { PencilIcon, SendIcon, SquareIcon, Trash2Icon } from "lucide-react";
import type { ArenaVerdict, ModelComparisonView } from "@orvlet/shared/model-comparisons";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { ComparisonTurnView } from "@/settings/model-comparisons/ComparisonTurnView.js";
import { comparisonModelLabel, type ComparisonModelChoice } from "@/settings/model-comparisons/modelComparisonsModel.js";

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * An open comparison (specs/model-comparisons.md): its turns side by side and one composer that
 * sends the same prompt to every model.
 */
export function ComparisonPane({
  comparison,
  choices,
  onSend,
  onStop,
  onVote,
  onRunCouncil,
  onRename,
  onDelete,
}: {
  comparison: ModelComparisonView;
  choices: readonly ComparisonModelChoice[];
  onSend: (prompt: string) => Promise<void>;
  onStop: () => void;
  onVote: (turnId: string, verdict: ArenaVerdict, note: string) => Promise<void>;
  onRunCouncil: (turnId: string, chairModel: string) => Promise<void>;
  onRename: (title: string) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const send = async () => {
    const prompt = draft.trim();
    if (!prompt || sending || comparison.running) return;
    setSending(true);
    try {
      await onSend(prompt);
      setDraft("");
    } catch (error) {
      toast(describe(error), { variant: "warning" });
    } finally {
      setSending(false);
    }
  };
  return (
    <div className="flex h-full flex-col gap-3" data-model-comparison={comparison.id}>
      <div className="flex items-center gap-2">
        {renaming !== null ? (
          <Input
            autoFocus
            className="h-7 flex-1"
            value={renaming}
            maxLength={80}
            onChange={(event) => setRenaming(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void onRename(renaming).then(() => setRenaming(null));
              if (event.key === "Escape") setRenaming(null);
            }}
          />
        ) : (
          <h3 className="min-w-0 flex-1 truncate text-ui-lg font-medium text-foreground" title={comparison.title || "New comparison"}>
            {comparison.title || "New comparison"}
          </h3>
        )}
        <span className="shrink-0 text-ui-sm text-foreground-subtle">{comparison.mode === "blind" ? "Blind arena" : "Side by side"}</span>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Rename" onClick={() => setRenaming(comparison.title)}>
          <PencilIcon aria-hidden="true" />
        </Button>
        <Button type="button" variant="ghost" size="icon-sm" aria-label="Delete comparison" onClick={() => void onDelete()}>
          <Trash2Icon aria-hidden="true" />
        </Button>
      </div>
      <div className="text-ui-sm text-foreground-subtle">
        {comparison.models
          ? comparison.models
              .map((model, index) => {
                const level = comparison.reasoningLevels?.[index];
                return `${comparison.mode === "blind" ? "" : `${index + 1}. `}${comparisonModelLabel(model, choices)}${level ? ` (${level})` : ""}`;
              })
              .join(" · ")
          : "Two models, hidden until you vote."}
        {" "}Speeds are end-to-end (they include the time to the first token).
      </div>
      <div className="min-h-0 flex-1 space-y-4 overflow-auto">
        {comparison.turns.length === 0 ? (
          <p className="text-ui-base text-foreground-subtle">Send a prompt; every model answers it with its own history.</p>
        ) : null}
        {comparison.turns.map((turn) => (
          <ComparisonTurnView
            key={turn.id}
            turn={turn}
            mode={comparison.mode}
            models={comparison.models}
            reasoningLevels={comparison.reasoningLevels}
            choices={choices}
            onRunCouncil={(chairModel: string) => void onRunCouncil(turn.id, chairModel)}
            {...(comparison.mode === "blind" ? { onVote: (verdict: ArenaVerdict, note: string) => void onVote(turn.id, verdict, note) } : {})}
          />
        ))}
      </div>
      <div className="flex items-end gap-2">
        <Textarea
          className="min-h-16 flex-1"
          placeholder="Send the same prompt to every model"
          value={draft}
          data-model-comparison-composer=""
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send();
            }
          }}
        />
        {comparison.running ? (
          <Button type="button" variant="outline" onClick={onStop}>
            <SquareIcon data-icon="inline-start" aria-hidden="true" />
            Stop
          </Button>
        ) : (
          <Button type="button" disabled={!draft.trim() || sending} data-model-comparison-send="" onClick={() => void send()}>
            <SendIcon data-icon="inline-start" aria-hidden="true" />
            Send
          </Button>
        )}
      </div>
    </div>
  );
}
