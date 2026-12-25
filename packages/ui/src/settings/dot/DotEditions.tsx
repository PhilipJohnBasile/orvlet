import { dotCardChatText, dotCardFeedbackOf, dotCardFeedbackText, type DotCardFeedbackDirection, type DotEditionCard } from "@orvlet/shared";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { Button } from "@/components/ui/button.js";
import type { DotState } from "@/hooks/useDot.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import { formatDateTime } from "@/settings/automationFormat.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

type Act = (action: () => Promise<unknown>, success?: string) => Promise<boolean>;

/**
 * Settings → Bot → Activity → Editions (specs/dots.md, "Daily editions"): the newest research
 * reports as at most five cards each. More or Less like this keeps a preference the next editions
 * follow (Remove feedback takes it back); Save to chat starts a new chat with the card; the sources
 * line revokes web or personal-data access; Stop editions turns the research schedule off.
 */
export function DotEditions({
  dot,
  act,
  blocked,
  onCreateTask,
}: {
  dot: DotState;
  act: Act;
  blocked: boolean;
  onCreateTask?: (request?: CreateTaskRequest) => void;
}) {
  const view = dot.view!;
  const settings = view.settings!;
  const research = settings.research;
  const feedbackFor = (title: string) =>
    settings.preferences
      .map((preference) => ({ preference, direction: dotCardFeedbackOf(preference.text, title) }))
      .find((entry) => entry.direction !== null);
  const curate = (card: DotEditionCard, direction: DotCardFeedbackDirection) =>
    void act(
      () => dot.run((service) => service.addFeedback({ text: dotCardFeedbackText(direction, card.title) })),
      direction === "more" ? "Future editions will have more like this." : "Future editions will have less like this.",
    );
  const setSource = (next: { allowWeb?: boolean; allowPersonalData?: boolean }, success: string) =>
    void act(
      () =>
        dot.run((service) =>
          service.setResearch({
            enabled: research.enabled,
            intervalHours: research.intervalHours,
            allowWeb: next.allowWeb ?? research.allowWeb,
            allowPersonalData: next.allowPersonalData ?? research.allowPersonalData === true,
          }),
        ),
      success,
    );

  return (
    <div className="space-y-2" data-testid="settings-dot-editions">
      <h4 className="text-ui-base font-medium text-foreground">Editions</h4>
      <p className="text-ui-sm text-foreground-subtle">
        Each finished research run is one edition of at most five cards. Tell {settings.name} what you want more or less of; the
        next editions follow it.
      </p>
      <div className="flex flex-wrap items-center gap-2 text-ui-sm text-foreground-subtle" data-testid="settings-dot-edition-sources">
        <span>
          {`Sources: this folder${research.allowWeb ? ", the web" : ""}${research.allowPersonalData ? ", your tasks and connected apps" : ""}.`}
        </span>
        {research.allowWeb ? (
          <Button size="sm" variant="ghost" disabled={blocked} data-testid="settings-dot-revoke-web" onClick={() => setSource({ allowWeb: false }, "Research no longer uses the web.")}>
            Revoke web
          </Button>
        ) : null}
        {research.allowPersonalData ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={blocked}
            data-testid="settings-dot-revoke-personal-data"
            onClick={() => setSource({ allowPersonalData: false }, "Research no longer reads your tasks and connected apps.")}
          >
            Revoke tasks and connected apps
          </Button>
        ) : null}
        {research.enabled ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={blocked}
            data-testid="settings-dot-stop-editions"
            onClick={() =>
              void act(
                () => dot.run((service) => service.setResearch({ enabled: false, intervalHours: research.intervalHours, allowWeb: research.allowWeb, allowPersonalData: research.allowPersonalData === true })),
                "Editions stopped. No more research runs are scheduled.",
              )
            }
          >
            Stop editions
          </Button>
        ) : null}
      </div>
      {dot.editions.length === 0 ? (
        <p className="text-ui-base text-foreground-subtle" data-testid="settings-dot-editions-empty">
          No editions yet. The first one appears after a research run finishes.
        </p>
      ) : (
        dot.editions.map((edition) => (
          <SettingsGroupCard key={edition.runId}>
            <div className="flex items-center justify-between gap-2 px-3 pt-2" data-testid="settings-dot-edition">
              <span className="text-ui-sm font-medium text-foreground">{`Edition of ${formatDateTime(edition.createdAt)}`}</span>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => requestOpenTaskForApproval({ taskId: edition.taskId, workspacePath: view.researchWorkspacePath, openWorkspaceIfMissing: true })}
              >
                Open
              </Button>
            </div>
            <ul aria-label={`Edition of ${formatDateTime(edition.createdAt)}`}>
              {edition.cards.map((card) => {
                const feedback = feedbackFor(card.title);
                return (
                  <li key={card.id} className="space-y-1 border-b border-border px-3 py-2 last:border-b-0" data-testid="settings-dot-edition-card">
                    <p className="text-ui-base font-medium text-foreground">{card.title}</p>
                    <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground-subtle">{card.body}</p>
                    <div className="flex flex-wrap gap-2">
                      {feedback ? (
                        <>
                          <span className="text-ui-sm text-foreground-subtle" data-testid="settings-dot-card-feedback">
                            {feedback.direction === "more" ? "You asked for more like this." : "You asked for less like this."}
                          </span>
                          <Button
                            size="sm"
                            variant="ghost"
                            disabled={blocked}
                            onClick={() => void act(() => dot.run((service) => service.removePreference({ id: feedback.preference.id })), "Feedback removed.")}
                          >
                            Remove feedback
                          </Button>
                        </>
                      ) : (
                        <>
                          <Button size="sm" variant="outline" disabled={blocked} onClick={() => curate(card, "more")}>
                            More like this
                          </Button>
                          <Button size="sm" variant="outline" disabled={blocked} onClick={() => curate(card, "less")}>
                            Less like this
                          </Button>
                        </>
                      )}
                      {onCreateTask ? (
                        <Button
                          size="sm"
                          variant="outline"
                          onClick={() => onCreateTask({ initialPrompt: dotCardChatText(settings.name, card) })}
                        >
                          Save to chat
                        </Button>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
          </SettingsGroupCard>
        ))
      )}
    </div>
  );
}
