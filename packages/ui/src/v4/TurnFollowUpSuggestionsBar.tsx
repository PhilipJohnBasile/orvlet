import { memo, useMemo, useState } from "react";
import { CornerDownRightIcon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { deriveTurnFollowUpSuggestions } from "@/v4/turnFollowUpSuggestionsModel.js";

export interface TurnFollowUpSuggestionsBarProps {
  turnId: string;
  assistantText: string;
  hasFileChanges: boolean;
  isFailed?: boolean;
  onSelectPrompt: (prompt: string) => void;
}

function TurnFollowUpSuggestionsBarImpl({
  turnId,
  assistantText,
  hasFileChanges,
  isFailed = false,
  onSelectPrompt,
}: TurnFollowUpSuggestionsBarProps) {
  const [dismissedTurnId, setDismissedTurnId] = useState<string | null>(null);

  const suggestions = useMemo(
    () => deriveTurnFollowUpSuggestions({ assistantText, hasFileChanges, isFailed }),
    [assistantText, hasFileChanges, isFailed],
  );

  if (dismissedTurnId === turnId || suggestions.length === 0) {
    return null;
  }

  return (
    <div
      data-testid="v4-turn-followup-suggestions"
      aria-label="Suggested follow-ups"
      className="mt-1 flex flex-wrap items-center gap-1.5"
    >
      {suggestions.map((item, index) => (
        <Button
          key={item.id}
          type="button"
          variant="outline"
          size="xs"
          data-testid={`v4-followup-chip-${item.id}`}
          onClick={() => {
            setDismissedTurnId(turnId);
            onSelectPrompt(item.prompt);
          }}
          style={{ animationDelay: `${index * 45}ms` }}
          className="max-w-full gap-1.5 border-card-border bg-card px-2.5 text-ui-sm font-normal text-foreground hover:border-input-border hover:bg-hover"
        >
          <CornerDownRightIcon className="size-3 shrink-0 text-foreground-subtle" aria-hidden="true" />
          <span className="truncate">{item.label}</span>
        </Button>
      ))}
      <Button
        type="button"
        variant="outline"
        size="icon-xs"
        className="border-card-border bg-card text-foreground-subtle hover:border-input-border hover:bg-hover hover:text-foreground"
        aria-label="Dismiss follow-up suggestions"
        onClick={() => setDismissedTurnId(turnId)}
      >
        <XIcon className="size-3" aria-hidden="true" />
      </Button>
    </div>
  );
}

export const TurnFollowUpSuggestionsBar = memo(TurnFollowUpSuggestionsBarImpl);
