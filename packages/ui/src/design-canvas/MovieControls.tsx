// Small form controls of the Movie row (specs/movie-projects.md, "Interface").
import { useEffect, useRef, useState } from "react";
import type { MovieShot } from "@orvlet/shared/movie-project";
import { Button } from "@/components/ui/button.js";

export const fieldClass = "rounded border border-border bg-background px-1 py-0.5 text-ui-xs";
export const randomId = (prefix: string) => `${prefix}-${Math.random().toString(16).slice(2, 10)}`;

/** A text field that saves on blur or Enter, and only when it changed. */
export function CommitInput({
  value,
  onCommit,
  label,
  testId,
  className,
  type = "text",
}: {
  value: string;
  onCommit: (value: string) => void;
  label: string;
  testId?: string;
  className?: string;
  type?: "text" | "number";
}) {
  const [draft, setDraft] = useState(value);
  const committed = useRef(value);
  useEffect(() => {
    setDraft(value);
    committed.current = value;
  }, [value]);
  const commit = () => {
    // Enter and the following blur must not save the same text twice.
    if (draft === committed.current) return;
    committed.current = draft;
    onCommit(draft);
  };
  return (
    <input
      aria-label={label}
      data-testid={testId}
      type={type}
      className={`${fieldClass} ${className ?? ""}`}
      value={draft}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === "Enter") commit();
      }}
    />
  );
}

/** Generated narration for one shot: text in, the Orvlet Engine's voice out (not lip-synced to the picture). */
export function NarrationControl({
  shot,
  available,
  busy,
  onSpeak,
  onClear,
}: {
  shot: MovieShot;
  available: boolean;
  busy: boolean;
  onSpeak: (text: string) => void;
  onClear: () => void;
}) {
  const [draft, setDraft] = useState(shot.narration?.text ?? "");
  useEffect(() => {
    setDraft(shot.narration?.text ?? "");
  }, [shot.narration?.text]);
  return (
    <div className="flex flex-wrap items-center gap-1" data-testid="movie-shot-narration-row">
      <input
        aria-label="Shot narration"
        data-testid="movie-shot-narration"
        className={`${fieldClass} w-72`}
        placeholder={available ? "Spoken line (generated speech)" : "Narration needs the Orvlet Engine"}
        value={draft}
        disabled={!available}
        maxLength={1000}
        onChange={(event) => setDraft(event.target.value)}
      />
      <Button size="xs" variant="outline" disabled={busy || !available || draft.trim() === ""} data-testid="movie-shot-narrate" onClick={() => onSpeak(draft)}>
        {shot.narration ? "Re-speak" : "Speak"}
      </Button>
      {shot.narration ? (
        <>
          <span className="text-foreground-subtle" data-testid="movie-shot-narration-info">
            {shot.narration.durationSeconds.toFixed(1)} s, generated speech (not lip-synced)
          </span>
          <Button size="xs" variant="outline" disabled={busy} data-testid="movie-shot-narration-clear" onClick={onClear}>
            Clear narration
          </Button>
        </>
      ) : null}
    </div>
  );
}
