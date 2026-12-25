// Parts of the flashcard decks dialog (specs/guided-study.md, "Flashcard decks").
import { useState } from "react";
import type { DeckView } from "@orvlet/shared/learning-decks";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";

export const DECK_REMINDER_PRESETS = [
  { cron: "0 18 * * *", label: "Every day at 18:00" },
  { cron: "30 7 * * 1-5", label: "Weekdays at 07:30" },
  { cron: "0 10 * * 0", label: "Sundays at 10:00" },
] as const;

export const SOURCE_STATUS_LABEL = { ok: "Available", changed: "Changed since saved", missing: "Missing" } as const;

export function reminderLabel(cron: string): string {
  return DECK_REMINDER_PRESETS.find((preset) => preset.cron === cron)?.label ?? cron;
}

export function newCardId(cards: DeckView["cards"]): string {
  for (let index = cards.length + 1; ; index++) {
    const id = `card-${index}`;
    if (!cards.some((card) => card.id === id)) return id;
  }
}

export function CardEditor({
  initial,
  busy,
  label,
  onSave,
  onCancel,
}: {
  initial: { front: string; back: string };
  busy: boolean;
  label: string;
  onSave: (value: { front: string; back: string }) => void;
  onCancel?: () => void;
}) {
  const [front, setFront] = useState(initial.front);
  const [back, setBack] = useState(initial.back);
  return (
    <div className="flex flex-col gap-2 rounded border border-border p-2" data-testid="deck-card-editor">
      <Textarea rows={2} aria-label="Question" placeholder="Question" value={front} maxLength={1000} onChange={(event) => setFront(event.target.value)} />
      <Textarea rows={2} aria-label="Answer" placeholder="Answer" value={back} maxLength={1000} onChange={(event) => setBack(event.target.value)} />
      <div className="flex justify-end gap-2">
        {onCancel ? (
          <Button size="xs" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
        <Button size="xs" disabled={busy || !front.trim() || !back.trim()} onClick={() => onSave({ front, back })}>
          {label}
        </Button>
      </div>
    </div>
  );
}

export function DeckTitleHeader({
  title,
  renaming,
  busy,
  onStartRename,
  onChangeRename,
  onCancelRename,
  onSaveRename,
}: {
  title: string;
  renaming: string | null;
  busy: boolean;
  onStartRename: () => void;
  onChangeRename: (value: string) => void;
  onCancelRename: () => void;
  onSaveRename: (title: string) => void;
}) {
  if (renaming !== null) {
    return (
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="Deck title" data-testid="deck-rename-input" value={renaming} maxLength={300} className="min-w-44 flex-1" onChange={(event) => onChangeRename(event.target.value)} />
        <Button size="xs" disabled={busy || !renaming.trim()} data-testid="deck-rename-save" onClick={() => onSaveRename(renaming.trim())}>
          Save
        </Button>
        <Button size="xs" variant="ghost" disabled={busy} onClick={onCancelRename}>
          Cancel
        </Button>
      </div>
    );
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="min-w-0 flex-1 break-words text-ui-lg font-medium">{title}</h3>
      <Button size="xs" variant="ghost" disabled={busy} data-testid="deck-rename" onClick={onStartRename}>
        Rename
      </Button>
    </div>
  );
}
