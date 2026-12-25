// Suggested-task chips under a turn (specs/suggested-tasks.md). Nothing starts unless the user
// presses Start task; Dismiss only closes the suggestion.
import { useMemo, useState } from "react";
import { CheckIcon, ListPlusIcon } from "lucide-react";
import type { SuggestedTaskRecord } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { announce } from "@/lib/liveAnnouncer.js";
import { requestStartSuggestedTask } from "@/lib/suggestedTaskStart.js";
import { logger } from "@/logger.js";
import { useSessionAnnotations } from "@/v4/SessionAnnotationsContext.js";
import { selectTurnSuggestions } from "@/v4/suggestedTasks.js";

export function SuggestedTaskChips({ turnId }: { turnId: string }) {
  const context = useSessionAnnotations();
  const suggestions = context?.annotations.suggestions;
  const turnByToolCallId = context?.suggestionTurnByToolCallId;
  const visible = useMemo(
    () =>
      turnByToolCallId ? selectTurnSuggestions(turnId, turnByToolCallId, suggestions ?? []) : [],
    [suggestions, turnByToolCallId, turnId],
  );
  if (!context || visible.length === 0) return null;
  return (
    <div className="mt-2 flex flex-col gap-2" data-testid="v4-suggested-task-chips">
      {visible.map((suggestion) => (
        <SuggestedTaskChip key={suggestion.suggestionId} suggestion={suggestion} />
      ))}
    </div>
  );
}

function SuggestedTaskChip({ suggestion }: { suggestion: SuggestedTaskRecord }) {
  const { intl } = useOrvletIntl();
  const context = useSessionAnnotations();
  const [pending, setPending] = useState<"start" | "dismiss" | null>(null);
  if (!context) return null;
  const started = suggestion.status === "started";

  const fail = (error: unknown) => {
    logger.warn("[suggested-tasks] updating a suggestion failed", error);
    toast(
      intl.formatMessage(
        { id: "suggestedTasks.updateFailed" },
        { message: error instanceof Error ? error.message : String(error) },
      ),
      { variant: "warning" },
    );
  };

  const start = () => {
    if (pending) return;
    const accepted = requestStartSuggestedTask({
      workspacePath: context.workspacePath,
      ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
      prompt: suggestion.prompt,
    });
    if (!accepted) {
      toast(intl.formatMessage({ id: "suggestedTasks.startUnavailable" }), { variant: "warning" });
      return;
    }
    setPending("start");
    context.annotations
      .closeSuggestion(suggestion.suggestionId, "started")
      .then(() =>
        announce(
          intl.formatMessage({ id: "suggestedTasks.startedAnnouncement" }, { title: suggestion.title }),
          "polite",
        ),
      )
      .catch(fail)
      .finally(() => setPending(null));
  };

  const dismiss = () => {
    if (pending) return;
    setPending("dismiss");
    context.annotations
      .closeSuggestion(suggestion.suggestionId, "dismissed")
      .then(() =>
        announce(
          intl.formatMessage(
            { id: "suggestedTasks.dismissedAnnouncement" },
            { title: suggestion.title },
          ),
          "polite",
        ),
      )
      .catch(fail)
      .finally(() => setPending(null));
  };

  const headingId = `suggested-task-${suggestion.suggestionId}`;
  return (
    <section
      aria-labelledby={headingId}
      data-testid={`v4-suggested-task-${suggestion.suggestionId}`}
      data-status={suggestion.status}
      className="flex min-w-0 items-start gap-3 rounded-xl border border-card-border bg-card px-3 py-2.5"
    >
      <ListPlusIcon className="mt-0.5 size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-ui-sm font-medium text-foreground-subtlest">
          {intl.formatMessage({ id: "suggestedTasks.label" })}
        </p>
        {/* Named by aria-labelledby; not a heading, so the transcript's heading order stays intact. */}
        <p id={headingId} className="truncate text-ui-base font-medium text-foreground">
          {suggestion.title}
        </p>
        <p className="text-ui-sm text-foreground-subtle">{suggestion.reason}</p>
      </div>
      {started ? (
        <span className="flex shrink-0 items-center gap-1 self-center text-ui-sm text-foreground-subtle">
          <CheckIcon className="size-3.5" aria-hidden="true" />
          {intl.formatMessage({ id: "suggestedTasks.started" })}
        </span>
      ) : (
        <div className="flex shrink-0 items-center gap-1.5 self-center">
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={pending !== null}
            aria-busy={pending === "dismiss" || undefined}
            aria-describedby={headingId}
            onClick={dismiss}
          >
            {intl.formatMessage({ id: "suggestedTasks.dismiss" })}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="default"
            disabled={pending !== null}
            aria-busy={pending === "start" || undefined}
            aria-describedby={headingId}
            onClick={start}
          >
            {intl.formatMessage({ id: "suggestedTasks.start" })}
          </Button>
        </div>
      )}
    </section>
  );
}
