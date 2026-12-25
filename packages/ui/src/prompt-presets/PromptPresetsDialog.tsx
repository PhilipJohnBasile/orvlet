// `/presets` (specs/prompt-presets.md): ten numbered prompt presets, inserted with the keyboard.
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import {
  PROMPT_PRESET_MAX_CHARS,
  TENFOLD_PROMPT,
  PROMPT_PRESET_SLOT_COUNT,
  normalizePromptPresets,
  promptPresetPreview,
  promptPresetSlotForKey,
  promptPresetSlotKey,
  setPromptPresetSlot,
} from "@orvlet/shared/prompt-presets";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Textarea } from "@/components/ui/textarea.js";
import { cn } from "@/components/lib/utils.js";

export interface PromptPresetsPanelProps {
  presets: unknown;
  /** The composer's current text, for Save draft here. */
  draftText: string;
  onInsert: (slot: number, text: string) => void;
  /** Built-in favorites never claim a personal slot. */
  showFavoriteShortcut?: boolean;
  onInsertFavorite?: (text: string) => void;
  /** Writes the whole ten-slot array. */
  onChange: (presets: (string | null)[]) => void;
  /** Shown when an empty slot is chosen. */
  onEmptySlot?: (slot: number) => void;
}

export function PromptPresetsPanel({ presets, draftText, onInsert, onInsertFavorite, showFavoriteShortcut = true, onChange, onEmptySlot }: PromptPresetsPanelProps) {
  const slots = normalizePromptPresets(presets);
  const [selected, setSelected] = useState(1);
  const [editing, setEditing] = useState<{ slot: number; text: string } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const favoriteRef = useRef<HTMLButtonElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!editing) listRef.current?.focus();
  }, [editing]);

  const insert = (slot: number) => {
    const text = slots[slot - 1];
    if (!text) {
      setNotice(`Slot ${promptPresetSlotKey(slot)} is empty.`);
      onEmptySlot?.(slot);
      return;
    }
    onInsert(slot, text);
  };

  const onListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (editing || event.metaKey || event.ctrlKey || event.altKey) return;
    const slot = promptPresetSlotForKey(event.key);
    if (slot !== null) {
      event.preventDefault();
      setSelected(slot);
      insert(slot);
      return;
    }
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (selected === 1 && event.key === "ArrowUp" && favoriteRef.current) {
        favoriteRef.current.focus();
        return;
      }
      const step = event.key === "ArrowDown" ? 1 : -1;
      setSelected((current) => ((current - 1 + step + PROMPT_PRESET_SLOT_COUNT) % PROMPT_PRESET_SLOT_COUNT) + 1);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      insert(selected);
    }
  };

  return (
    <div className="space-y-2" data-prompt-presets="">
      {onInsertFavorite && !editing ? (
        <section aria-label="Orvlet favorites" className="flex items-center justify-between gap-3 rounded-xl border border-border px-3 py-2">
          <div className="min-w-0">
            <p className="text-ui-sm text-foreground-subtle">Orvlet favorites</p>
            <p className="text-ui-base font-medium">{TENFOLD_PROMPT.title}</p>
          </div>
          <Button
            size="sm"
            variant="outline"
            type="button"
            ref={favoriteRef}
            aria-label={TENFOLD_PROMPT.title}
            onKeyDown={(event) => {
              if (event.key === "ArrowDown") {
                event.preventDefault();
                listRef.current?.focus();
              }
            }}
            title={TENFOLD_PROMPT.text}
            onClick={() => onInsertFavorite(TENFOLD_PROMPT.text)}
          >
            Insert{showFavoriteShortcut && <span className="font-mono text-ui-xs">/{TENFOLD_PROMPT.command}</span>}
          </Button>
        </section>
      ) : null}
      <div
        ref={listRef}
        role="listbox"
        tabIndex={0}
        aria-label="Prompt presets"
        aria-activedescendant={`prompt-preset-${selected}`}
        className="flex flex-col gap-0.5 rounded-xl border border-border p-1 outline-none"
        onKeyDown={onListKeyDown}
      >
        {slots.map((text, index) => {
          const slot = index + 1;
          const key = promptPresetSlotKey(slot);
          const isEditing = editing?.slot === slot;
          return (
            <div
              key={slot}
              id={`prompt-preset-${slot}`}
              role="option"
              aria-selected={selected === slot}
              data-preset-slot={slot}
              className={cn(
                "flex flex-col gap-1 rounded-lg px-2 py-1",
                selected === slot ? "bg-selected" : "hover:bg-hover",
              )}
              onMouseEnter={() => setSelected(slot)}
            >
              <div className="flex items-center gap-2">
                <kbd className="w-4 shrink-0 text-center font-mono text-ui-xs text-foreground-subtle">{key}</kbd>
                <span
                  className={cn(
                    "min-w-0 flex-1 truncate text-ui-base",
                    text ? "text-foreground" : "text-foreground-subtlest",
                  )}
                  title={text ?? undefined}
                >
                  {text ? promptPresetPreview(text) : "Empty"}
                </span>
                {!isEditing ? (
                  <div className="flex shrink-0 items-center gap-1">
                    <Button size="sm" variant="ghost" disabled={!text} onClick={() => insert(slot)}>
                      Insert
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!draftText.trim()}
                      onClick={() => {
                        onChange(setPromptPresetSlot(slots, slot, draftText));
                        setNotice(`Saved the draft in slot ${key}.`);
                      }}
                    >
                      Save draft here
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setEditing({ slot, text: text ?? "" })}>
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={!text}
                      onClick={() => {
                        onChange(setPromptPresetSlot(slots, slot, null));
                        setNotice(`Cleared slot ${key}.`);
                      }}
                    >
                      Clear
                    </Button>
                  </div>
                ) : null}
              </div>
              {isEditing ? (
                <div className="flex flex-col gap-1 pl-6">
                  <Textarea
                    aria-label={`Preset ${key}`}
                    value={editing.text}
                    maxLength={PROMPT_PRESET_MAX_CHARS}
                    rows={3}
                    autoFocus
                    onChange={(event) => setEditing({ slot, text: event.target.value })}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.stopPropagation();
                        setEditing(null);
                      }
                    }}
                  />
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(null)}>
                      Cancel
                    </Button>
                    <Button
                      size="sm"
                      onClick={() => {
                        onChange(setPromptPresetSlot(slots, slot, editing.text));
                        setEditing(null);
                        setNotice(`Saved slot ${key}.`);
                      }}
                    >
                      Save
                    </Button>
                  </div>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      <p className="text-ui-sm text-foreground-subtle" role="status">
        {notice ?? "Press 1 to 9 or 0 to insert that slot, or move with the arrow keys and press Enter."}
      </p>
    </div>
  );
}

export function PromptPresetsDialog({
  open,
  onOpenChange,
  ...panel
}: PromptPresetsPanelProps & { open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto" data-prompt-presets-dialog="">
        <DialogHeader>
          <DialogTitle>Prompt presets</DialogTitle>
          <DialogDescription>
            Choose a favorite or save a prompt in one of ten slots. You can edit it before sending.
          </DialogDescription>
        </DialogHeader>
        <PromptPresetsPanel {...panel} />
      </DialogContent>
    </Dialog>
  );
}
