// Who carried out a turn (specs/multi-ai-chat.md): the same line for every AI, from the turn's own
// attribution. A turn from before attribution shows nothing.
import { memo } from "react";
import { aiAttributionLabel, aiHandoffNoticeText, type AiAttribution } from "@orvlet/shared/ai-participants";
import { AgentProviderIcon } from "@/components/ui/AgentProviderIcon.js";

export const TurnAiLabel = memo(function TurnAiLabel({ ai }: { ai: AiAttribution | undefined }) {
  if (!ai) return null;
  return (
    <div
      data-testid="v4-turn-ai"
      data-ai-id={ai.id}
      data-ai-location={ai.location}
      className="min-w-0 truncate text-ui-sm text-foreground-subtlest"
    >
      <span className="inline-flex min-w-0 items-center gap-1 opacity-0 transition-opacity group-hover/turn:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
        {/* The integration's mark (an instance shows its integration's brand); decorative, the text is the name. */}
        <AgentProviderIcon agentId={ai.integration} className="size-3.5" />
        <span className="truncate">{aiAttributionLabel(ai)}</span>
      </span>
      {ai.handoff ? (
        <div data-testid="v4-turn-ai-handoff" className="truncate text-ui-sm text-foreground-subtle">
          {aiHandoffNoticeText(ai.handoff)}
          {ai.handoff.egress ? <span data-testid="v4-turn-ai-egress">{` ${ai.handoff.egress}`}</span> : null}
        </div>
      ) : null}
    </div>
  );
});
