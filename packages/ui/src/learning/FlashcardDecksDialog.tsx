// Saved flashcard decks of a local task (specs/guided-study.md, "Flashcard decks"): list, practice
// with known/missed marks and a resumable shuffle, edit cards and sources, and an explicit practice
// reminder in the existing scheduler. The Local Host owns every deck; this dialog shows what it returns.
import { useCallback, useEffect, useRef, useState } from "react";
import type { DeckSummary, DeckView } from "@orvlet/shared/learning-decks";
import type { DeckRef, ILearningService } from "@orvlet/services";
import { cn } from "@/components/lib/utils.js";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import { errorText, type ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";

import { CardEditor, DECK_REMINDER_PRESETS, DeckTitleHeader, SOURCE_STATUS_LABEL, newCardId, reminderLabel } from "@/learning/flashcardDeckParts.js";

export function FlashcardDecksDialog({
  target,
  taskId,
  initialDeckId,
  onClose,
}: {
  target: ProjectAuthoringTarget;
  taskId: string;
  initialDeckId?: string;
  onClose: () => void;
}) {
  const service: ILearningService | null = useOptionalBaseWorkspaceServices()?.learningService ?? null;
  const [decks, setDecks] = useState<DeckSummary[] | null>(null);
  const [damaged, setDamaged] = useState(0);
  const [selected, setSelected] = useState<string | null>(initialDeckId ?? null);
  const [deck, setDeck] = useState<DeckView | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [flipped, setFlipped] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);
  const [preset, setPreset] = useState<string>(DECK_REMINDER_PRESETS[0].cron);
  const [renaming, setRenaming] = useState<string | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const seq = useRef(0);
  const taskRef = { workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}), taskId };
  const deckRef = (deckId: string): DeckRef => ({ ...taskRef, deckId });

  const refreshList = useCallback(async () => {
    if (!service) return;
    const current = ++seq.current;
    try {
      const listed = await service.listDecks(taskRef);
      if (current !== seq.current) return;
      setDecks(listed.decks);
      setDamaged(listed.damaged);
      setSelected((value) => value ?? listed.decks[0]?.id ?? null);
    } catch (listError) {
      if (current === seq.current) setError(errorText(listError));
    }
    // taskRef is rebuilt each render from stable primitives.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, target.workspacePath, target.workspaceIdentity, taskId]);

  useEffect(() => {
    void refreshList();
  }, [refreshList]);

  useEffect(() => {
    if (!service || !selected) {
      setDeck(null);
      return;
    }
    let live = true;
    setError(null);
    service
      .getDeck(deckRef(selected))
      .then((next) => {
        if (live) setDeck(next);
      })
      .catch((loadError: unknown) => {
        if (!live) return;
        setDeck(null);
        setError(errorText(loadError));
      });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [service, selected, target.workspacePath, target.workspaceIdentity, taskId]);

  const currentId = deck ? deck.progress.order[deck.progress.position] : undefined;
  useEffect(() => setFlipped(false), [currentId, deck?.updatedAt]);

  const run = async (operation: () => Promise<DeckView>, done?: string) => {
    setBusy(true);
    setError(null);
    try {
      const next = await operation();
      setDeck(next);
      if (done) toast(done);
      void refreshList();
      return true;
    } catch (runError) {
      logger.warn("[flashcard-decks] a deck change failed");
      setError(errorText(runError));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!service || !deck) return;
    setBusy(true);
    try {
      const result = await service.deleteDeck(deckRef(deck.id));
      toast(result.reminderCancelled ? "Deck deleted and its practice reminder cancelled." : "Deck deleted.");
      setDeck(null);
      setSelected(null);
      setConfirmDelete(false);
      await refreshList();
    } catch (deleteError) {
      setError(errorText(deleteError));
    } finally {
      setBusy(false);
    }
  };

  const card = deck?.cards.find((entry) => entry.id === currentId);
  const cardSource = card?.source ? deck?.sources.find((entry) => entry.id === card.source) : undefined;

  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="max-h-[85vh] max-w-3xl gap-4 overflow-y-auto" data-testid="flashcard-decks-dialog">
        <DialogHeader>
          <DialogTitle>Flashcard decks</DialogTitle>
          <DialogDescription>Decks saved in this task. They stay on this computer; practice progress is kept between sessions.</DialogDescription>
        </DialogHeader>
        {!service ? <p className="text-ui-sm">Flashcard decks are available in the desktop app for local projects.</p> : null}
        <div className="grid min-h-0 grid-cols-1 gap-4 sm:grid-cols-[12rem_1fr]">
          <ul className="flex flex-col gap-1" aria-label="Decks" data-testid="flashcard-deck-list">
            {decks?.length === 0 ? <li className="text-ui-sm text-foreground-subtle">No decks yet. Use Save as deck on a flashcards answer.</li> : null}
            {(decks ?? []).map((entry) => (
              <li key={entry.id}>
                <button
                  type="button"
                  className={cn("flex w-full flex-col rounded px-2 py-1.5 text-left hover:bg-surface-hover", selected === entry.id && "bg-surface-hover")}
                  data-testid={`flashcard-deck-${entry.id}`}
                  onClick={() => {
                    setSelected(entry.id);
                    setRenaming(null);
                    setConfirmDelete(false);
                    setEditing(null);
                    setAdding(false);
                  }}
                >
                  <span className="break-words text-ui-sm font-medium">{entry.title}</span>
                  <span className="text-ui-xs text-foreground-subtle">
                    {entry.cards} cards · {entry.known} known · {entry.missed} missed
                  </span>
                </button>
              </li>
            ))}
            {damaged > 0 ? <li className="text-ui-xs text-warning">{damaged} deck files could not be read and were left unchanged.</li> : null}
          </ul>
          {deck ? (
            <div className="flex min-w-0 flex-col gap-4" data-testid="flashcard-deck-view" data-deck-id={deck.id}>
              <DeckTitleHeader
                title={deck.title}
                renaming={renaming}
                busy={busy}
                onStartRename={() => setRenaming(deck.title)}
                onChangeRename={setRenaming}
                onCancelRename={() => setRenaming(null)}
                onSaveRename={(title) =>
                  void run(() => service!.renameDeck({ ...deckRef(deck.id), title }), "Deck renamed.").then((ok) => {
                    if (ok) setRenaming(null);
                  })
                }
              />
              <section className="flex flex-col gap-2" aria-label="Practice" data-testid="deck-practice" data-deck-position={deck.progress.position} data-deck-card={currentId ?? ""}>
                <p className="text-ui-xs text-foreground-subtle" data-testid="deck-progress">
                  {card ? `Card ${deck.progress.position + 1} of ${deck.progress.order.length}` : `All ${deck.progress.order.length} cards practiced`} · Known{" "}
                  {deck.progress.known} · Missed {deck.progress.missed}
                  {deck.progress.shuffled ? " · Shuffled" : ""}
                </p>
                {card ? (
                  <>
                    <button
                      type="button"
                      className="min-h-24 w-full rounded-lg border border-border bg-card p-4 text-left"
                      aria-pressed={flipped}
                      aria-label={flipped ? "Show the question" : "Show the answer"}
                      data-testid="deck-practice-card"
                      data-face={flipped ? "back" : "front"}
                      onClick={() => setFlipped((value) => !value)}
                    >
                      <span className="block whitespace-pre-wrap break-words text-ui-base">{flipped ? card.back : card.front}</span>
                      {deck.progress.results[card.id] ? (
                        <span className="mt-2 block text-ui-xs text-foreground-subtle">Last time: {deck.progress.results[card.id]}</span>
                      ) : null}
                    </button>
                    {flipped && cardSource ? (
                      <p className="text-ui-caption text-foreground-subtle" data-testid="deck-practice-citation">
                        Source: {cardSource.label} ({cardSource.path}, {SOURCE_STATUS_LABEL[cardSource.status].toLowerCase()})
                        {card.quote ? ` — “${card.quote}”` : card.sourceStatus === "missing" ? " — excerpt withheld because the source is missing" : ""}
                      </p>
                    ) : null}
                  </>
                ) : null}
                <div className="flex flex-wrap gap-2">
                  {card ? (
                    <>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || !flipped}
                        data-testid="deck-mark-known"
                        onClick={() => void run(() => service!.recordDeckPractice({ ...deckRef(deck.id), cardId: card.id, outcome: "known" }))}
                      >
                        I knew it
                      </Button>
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={busy || !flipped}
                        data-testid="deck-mark-missed"
                        onClick={() => void run(() => service!.recordDeckPractice({ ...deckRef(deck.id), cardId: card.id, outcome: "missed" }))}
                      >
                        I missed it
                      </Button>
                    </>
                  ) : null}
                  <Button size="sm" variant="ghost" disabled={busy} data-testid="deck-shuffle" onClick={() => void run(() => service!.shuffleDeck(deckRef(deck.id)), "Shuffled. Practice starts from the first card of the new order.")}>
                    Shuffle
                  </Button>
                  <Button size="sm" variant="ghost" disabled={busy} data-testid="deck-restart" onClick={() => void run(() => service!.restartDeckPractice(deckRef(deck.id)))}>
                    Start over
                  </Button>
                </div>
              </section>

              <section className="flex flex-col gap-2" aria-label="Sources">
                <h4 className="text-ui-sm font-medium">Sources</h4>
                {deck.sources.length === 0 ? <p className="text-ui-xs text-foreground-subtle">No sources cited.</p> : null}
                <ul className="flex flex-col gap-1" data-testid="deck-sources">
                  {deck.sources.map((source) => (
                    <li key={source.id} className="flex items-center justify-between gap-2 text-ui-sm" data-source-status={source.status}>
                      <span className="min-w-0 break-words">
                        {source.label} <span className="font-mono text-ui-xs text-foreground-subtle">{source.path}</span>{" "}
                        <Badge variant={source.status === "ok" ? "secondary" : "outline"}>{SOURCE_STATUS_LABEL[source.status]}</Badge>
                      </span>
                      <Button
                        size="xs"
                        variant="ghost"
                        disabled={busy}
                        aria-label={`Remove source ${source.label}`}
                        onClick={() => void run(() => service!.removeDeckSource({ ...deckRef(deck.id), sourceId: source.id }), "Source removed with its quotes.")}
                      >
                        Remove
                      </Button>
                    </li>
                  ))}
                </ul>
              </section>

              <section className="flex flex-col gap-2" aria-label="Cards">
                <div className="flex items-center justify-between">
                  <h4 className="text-ui-sm font-medium">Cards ({deck.cards.length})</h4>
                  <Button size="xs" variant="outline" disabled={busy} data-testid="deck-add-card" onClick={() => setAdding(true)}>
                    Add card
                  </Button>
                </div>
                {adding ? (
                  <CardEditor
                    initial={{ front: "", back: "" }}
                    busy={busy}
                    label="Add"
                    onCancel={() => setAdding(false)}
                    onSave={(value) =>
                      void run(() => service!.saveDeckCard({ ...deckRef(deck.id), card: { id: newCardId(deck.cards), ...value } }), "Card added.").then((ok) => {
                        if (ok) setAdding(false);
                      })
                    }
                  />
                ) : null}
                <ul className="flex flex-col gap-2" data-testid="deck-cards">
                  {deck.cards.map((entry) => (
                    <li key={entry.id} className="rounded border border-border p-2 text-ui-sm" data-deck-card-id={entry.id}>
                      {editing === entry.id ? (
                        <CardEditor
                          initial={entry}
                          busy={busy}
                          label="Save"
                          onCancel={() => setEditing(null)}
                          onSave={(value) =>
                            void run(
                              () =>
                                service!.saveDeckCard({
                                  ...deckRef(deck.id),
                                  card: { id: entry.id, ...value, ...(entry.source ? { source: entry.source } : {}), ...(entry.quote ? { quote: entry.quote } : {}) },
                                }),
                              "Card saved.",
                            ).then((ok) => {
                              if (ok) setEditing(null);
                            })
                          }
                        />
                      ) : (
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <p className="whitespace-pre-wrap break-words font-medium">{entry.front}</p>
                            <p className="whitespace-pre-wrap break-words text-foreground-subtle">{entry.back}</p>
                            {deck.progress.results[entry.id] ? <p className="text-ui-xs text-foreground-subtle">{deck.progress.results[entry.id]}</p> : null}
                          </div>
                          <div className="flex shrink-0 gap-1">
                            <Button size="xs" variant="ghost" disabled={busy} aria-label={`Edit card ${entry.id}`} onClick={() => setEditing(entry.id)}>
                              Edit
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              disabled={busy}
                              aria-label={`Delete card ${entry.id}`}
                              onClick={() => void run(() => service!.deleteDeckCard({ ...deckRef(deck.id), cardId: entry.id }), "Card deleted.")}
                            >
                              Delete
                            </Button>
                          </div>
                        </div>
                      )}
                    </li>
                  ))}
                </ul>
              </section>

              <section className="flex flex-col gap-2" aria-label="Practice reminder" data-testid="deck-reminder" data-reminder-state={deck.reminder?.state ?? "none"}>
                <h4 className="text-ui-sm font-medium">Practice reminder</h4>
                {deck.reminder ? (
                  <div className="flex flex-wrap items-center gap-2 text-ui-sm">
                    <span>
                      {reminderLabel(deck.reminder.cron)} ·{" "}
                      {deck.reminder.state === "gone" ? "removed from Automations" : deck.reminder.state === "paused" ? "paused" : "active"}
                    </span>
                    {deck.reminder.state !== "gone" ? (
                      <Button
                        size="xs"
                        variant="outline"
                        disabled={busy}
                        data-testid="deck-reminder-pause"
                        onClick={() =>
                          void run(
                            () => service!.setDeckReminderPaused({ ...deckRef(deck.id), paused: deck.reminder!.state === "active" }),
                            deck.reminder!.state === "active" ? "Reminder paused." : "Reminder resumed.",
                          )
                        }
                      >
                        {deck.reminder.state === "active" ? "Pause" : "Resume"}
                      </Button>
                    ) : null}
                    <Button size="xs" variant="ghost" disabled={busy} data-testid="deck-reminder-cancel" onClick={() => void run(() => service!.cancelDeckReminder(deckRef(deck.id)), "Reminder cancelled.")}>
                      Cancel reminder
                    </Button>
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-2">
                    <Select value={preset} onValueChange={setPreset}>
                      <SelectTrigger size="sm" aria-label="Reminder time" className="w-48 min-w-0 justify-between" data-testid="deck-reminder-time">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {DECK_REMINDER_PRESETS.map((entry) => (
                          <SelectItem key={entry.cron} value={entry.cron}>
                            {entry.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={busy}
                      data-testid="deck-reminder-schedule"
                      onClick={() => void run(() => service!.scheduleDeckReminder({ ...deckRef(deck.id), cron: preset }), "Reminder scheduled. It appears in Automations and posts in this task.")}
                    >
                      Schedule reminder
                    </Button>
                  </div>
                )}
                <p className="text-ui-xs text-foreground-subtle">A reminder is an automation in this task, run by the same scheduler as other automations.</p>
              </section>

              <div className="flex justify-end gap-2 border-t border-border pt-3">
                {confirmDelete ? (
                  <>
                    <span className="text-ui-sm">Delete this deck{deck.reminder ? " and its reminder" : ""}?</span>
                    <Button size="sm" variant="ghost" onClick={() => setConfirmDelete(false)}>
                      Keep
                    </Button>
                    <Button size="sm" variant="destructive" disabled={busy} data-testid="deck-delete-confirm" onClick={() => void remove()}>
                      Delete deck
                    </Button>
                  </>
                ) : (
                  <Button size="sm" variant="ghost" disabled={busy} data-testid="deck-delete" onClick={() => setConfirmDelete(true)}>
                    Delete deck…
                  </Button>
                )}
              </div>
            </div>
          ) : null}
        </div>
        {error ? (
          <p className="text-ui-sm text-destructive" role="alert" data-testid="flashcard-decks-error">
            {error}
          </p>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
