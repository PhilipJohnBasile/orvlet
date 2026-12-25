import { useState, type KeyboardEvent } from "react";
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";

export function VoiceDictionaryRow({
  vocabulary,
  disabled = false,
  onChange,
}: {
  vocabulary: string[];
  disabled?: boolean;
  onChange: (vocabulary: string[]) => void;
}) {
  const [draftWord, setDraftWord] = useState("");

  const handleAdd = () => {
    const trimmed = draftWord.trim();
    if (!trimmed || vocabulary.includes(trimmed)) return;
    onChange([...vocabulary, trimmed]);
    setDraftWord("");
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      handleAdd();
    }
  };

  const handleRemove = (wordToRemove: string) => {
    onChange(vocabulary.filter((word) => word !== wordToRemove));
  };

  // A full-width row: the field, Add and the word list need more room than the control column.
  return (
    <div className="border-t border-border px-4 py-3 first:border-t-0">
      <div className="text-ui-base font-medium text-foreground">Dictation dictionary</div>
      <div className="mt-1 text-ui-base leading-6 text-foreground-subtle">
        Names and technical terms the on-device recognizer should expect. The first 100 are used; they make these spellings more likely but cannot guarantee them.
      </div>
        <div className="mt-3 flex w-full flex-col gap-2.5" data-testid="settings-voice-custom-vocabulary">
          <div className="flex items-center gap-2">
            <Input
              type="text"
              placeholder="Add word or phrase (e.g. Kubernetes, OAuth, Orvlet)"
              value={draftWord}
              disabled={disabled}
              onChange={(e) => setDraftWord(e.target.value)}
              onKeyDown={handleKeyDown}
              className="min-w-0 flex-1 text-ui-base"
              aria-label="Add custom word to dictionary"
            />
            <Button
              type="button"
              variant="outline"
              disabled={disabled || !draftWord.trim()}
              onClick={handleAdd}
              aria-label="Add term"
            >
              <Plus className="size-4" />
              <span>Add</span>
            </Button>
          </div>
          {vocabulary.length > 0 ? (
            <div className="flex flex-wrap gap-1.5 pt-1">
              {vocabulary.map((word) => (
                <span
                  key={word}
                  className="inline-flex items-center gap-1 rounded-md border border-line bg-code px-2 py-0.5 font-mono text-ui-sm text-foreground"
                >
                  <span>{word}</span>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => handleRemove(word)}
                    className="ml-0.5 rounded-sm p-0.5 text-foreground-subtle hover:text-foreground"
                    aria-label={`Remove ${word}`}
                  >
                    <X className="size-3" />
                  </button>
                </span>
              ))}
            </div>
          ) : (
            <p className="text-ui-sm text-foreground-subtle">No custom words added yet.</p>
          )}
        </div>
    </div>
  );
}
