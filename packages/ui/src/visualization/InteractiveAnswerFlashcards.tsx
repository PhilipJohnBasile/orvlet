import { useCallback, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { errorText, isLocalAuthoringTarget, requestProjectAuthoring } from "@/project-authoring/projectAuthoringRequests.js";
import { useHtmlWidgetScope } from "./HtmlWidgetBlock.js";
import { useAnswerInteractionState } from "./InteractiveAnswerState.js";
import {
  flashcardsDeckInput,
  normalizeFlashcardsState,
  type FlashcardsComponent,
  type FlashcardsState,
} from "./interactiveAnswerFlashcardsModel.js";

// Flashcards card (specs/guided-study.md, "Flashcard decks"). Practice here is local and ephemeral;
// Save as deck stores the card's definition as a deck of this task on the Local Host.

export function AnswerFlashcards({ component, stateKey }: { component: FlashcardsComponent; stateKey: string }) {
  const [interaction, update] = useAnswerInteractionState(stateKey);
  const state = normalizeFlashcardsState(component, interaction.flashcards);
  const scope = useHtmlWidgetScope();
  const service = useOptionalBaseWorkspaceServices()?.learningService ?? null;
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const set = useCallback(
    (change: (current: FlashcardsState) => FlashcardsState) =>
      update((current) => ({ ...current, flashcards: change(current.flashcards ?? {}) })),
    [update],
  );
  const card = component.cards[state.index];
  const source = card?.source ? component.sources?.find((entry) => entry.id === card.source) : undefined;
  const known = Object.values(state.results).filter((value) => value === "known").length;
  const missed = Object.values(state.results).filter((value) => value === "missed").length;
  const canSave =
    service !== null &&
    scope?.workspacePath &&
    scope.responseKey &&
    isLocalAuthoringTarget({ workspaceIdentity: scope.workspaceIdentity, remoteSessionId: scope.workspaceRemoteSessionId ?? null });
  const target = scope?.workspacePath
    ? { workspacePath: scope.workspacePath, ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}) }
    : null;

  const save = async () => {
    if (!canSave || !service || !scope?.workspacePath || saving) return;
    setSaving(true);
    setStatus(null);
    try {
      const deck = await service.createDeck({ ...target!, taskId: scope.taskId, deck: flashcardsDeckInput(component) });
      set((current) => ({ ...current, savedDeckId: deck.id }));
      setStatus(`Saved as the deck "${deck.title}" in this task.`);
    } catch (error) {
      logger.warn("[flashcards] saving the deck failed");
      setStatus(`Could not save the deck: ${errorText(error)}`);
    } finally {
      setSaving(false);
    }
  };

  const mark = (outcome: "known" | "missed") =>
    set((current) => {
      const normalized = normalizeFlashcardsState(component, current);
      const id = component.cards[normalized.index]?.id;
      if (!id) return current;
      return { ...current, results: { ...normalized.results, [id]: outcome }, index: normalized.index + 1, flipped: false };
    });

  return (
    <div className="flex flex-col gap-3" data-flashcards-index={state.index}>
      <p className="text-ui-xs text-foreground-subtle">
        {card ? `Card ${state.index + 1} of ${component.cards.length}` : "All cards done"} · Known {known} · Missed {missed}
      </p>
      {card ? (
        <>
          <button
            type="button"
            className="min-h-24 w-full rounded-lg border border-border bg-card p-4 text-left"
            aria-label={state.flipped ? "Show the question" : "Show the answer"}
            aria-pressed={state.flipped}
            data-flashcards-face={state.flipped ? "back" : "front"}
            onClick={() => set((current) => ({ ...current, flipped: !normalizeFlashcardsState(component, current).flipped }))}
          >
            <span className="block whitespace-pre-wrap break-words text-ui-base">{state.flipped ? card.back : card.front}</span>
            <span className="mt-2 block text-ui-xs text-foreground-subtle">{state.flipped ? "Answer" : "Question · select to flip"}</span>
          </button>
          {state.flipped && source ? (
            <p className="text-ui-caption text-foreground-subtle" data-flashcards-citation>
              Source: {source.label} ({source.path}){card.quote ? ` — “${card.quote}”` : ""}
            </p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" variant="outline" disabled={!state.flipped} onClick={() => mark("known")}>
              I knew it
            </Button>
            <Button size="sm" variant="outline" disabled={!state.flipped} onClick={() => mark("missed")}>
              I missed it
            </Button>
          </div>
        </>
      ) : (
        <div>
          <Button size="sm" variant="outline" onClick={() => set((current) => ({ ...current, index: 0, flipped: false, results: {} }))}>
            Practice again
          </Button>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        {canSave ? (
          state.savedDeckId ? (
            <Button
              size="sm"
              variant="secondary"
              onClick={() => {
                if (!target || !scope) return;
                requestProjectAuthoring({ kind: "flashcard-decks", target, taskId: scope.taskId, deckId: state.savedDeckId! });
              }}
            >
              Open saved deck
            </Button>
          ) : (
            <Button size="sm" variant="secondary" disabled={saving} onClick={() => void save()}>
              {saving ? "Saving…" : "Save as deck"}
            </Button>
          )
        ) : null}
        <span className="text-ui-xs text-foreground-subtle" role="status" data-flashcards-status>
          {status ?? (canSave ? "Practice here is not saved. Save as deck keeps your progress across sessions." : "Practice here is not saved.")}
        </span>
      </div>
    </div>
  );
}
