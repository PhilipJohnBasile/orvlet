import type { OrvletTaskAiUsage } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/**
 * A suggestion of an AI for the next turn (specs/multi-ai-chat.md, "Suggest the right AI for a turn", row 3233). It states its
 * reason, switches nothing by itself (Switch is the user's own action) and can be turned off for the task.
 */
export function AiSuggestionChip({
  suggestion,
  onSwitch,
  onTurnOff,
}: {
  suggestion: OrvletTaskAiUsage["suggestion"];
  onSwitch: (suggestion: NonNullable<OrvletTaskAiUsage["suggestion"]>) => void;
  onTurnOff: () => void;
}) {
  const { intl } = useOrvletIntl();
  if (suggestion?.state !== "suggest" || !suggestion.aiId || !suggestion.title) return null;
  const { aiId, title } = suggestion;
  return (
    <div
      className="mx-auto flex w-full max-w-3xl flex-wrap items-center gap-2 px-4 py-1 text-ui-sm text-foreground-subtle"
      data-testid="v4-ai-suggestion"
      data-ai-id={aiId}
    >
      <span className="min-w-0 flex-1" data-testid="v4-ai-suggestion-text">
        {intl.formatMessage({ id: "chat.suggestion.text" }, { title })} <span data-testid="v4-ai-suggestion-reason">{suggestion.reason}</span>
      </span>
      <Button type="button" size="sm" variant="outline" data-testid="v4-ai-suggestion-switch" onClick={() => onSwitch(suggestion)}>
        {intl.formatMessage({ id: "chat.suggestion.switch" }, { title })}
      </Button>
      <Button type="button" size="sm" variant="ghost" data-testid="v4-ai-suggestion-off" onClick={onTurnOff}>
        {intl.formatMessage({ id: "chat.suggestion.off" })}
      </Button>
    </div>
  );
}
