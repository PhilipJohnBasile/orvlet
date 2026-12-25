// The Second look note above the composer (specs/second-look.md, "Note"): at most one per task, with
// its kind, its token cost and Dismiss. The Local Host owns the notes; this view projects them.
import { useEffect, useState } from "react";
import type { ISecondLookService, SecondLookNoteView, SecondLookState, SecondOpinionView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { logger } from "@/logger.js";

const KIND_LABEL: Record<SecondLookNoteView["kind"], string> = {
  "skipped-tests": "Tests",
  "unanswered-question": "Question",
  "failed-command": "Failed command",
  other: "Note",
};

export function useSecondLookState(service: ISecondLookService | null): SecondLookState | null {
  const [state, setState] = useState<SecondLookState | null>(null);
  useEffect(() => {
    if (!service) return;
    let disposed = false;
    const subscription = service.onDidChangeState((next) => !disposed && setState(next));
    void service
      .getState()
      .then((next) => !disposed && setState(next))
      .catch((error: unknown) => logger.warn("[second-look] could not read notes", error));
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [service]);
  return state;
}

export function SecondLookNote({ service, note }: { service: ISecondLookService; note: SecondLookNoteView }) {
  const tokens = note.usage ? note.usage.promptTokens + note.usage.completionTokens : undefined;
  return (
    <div
      className="mb-2 flex items-start gap-2 rounded-lg border border-border bg-card px-3 py-2"
      role="status"
      data-testid="second-look-note"
    >
      <span className="shrink-0 rounded bg-tag px-1.5 text-ui-xs text-foreground-subtle">Second look · {KIND_LABEL[note.kind]}</span>
      <span className="min-w-0 flex-1 text-ui-sm text-foreground">{note.text}</span>
      {tokens !== undefined ? <span className="shrink-0 text-ui-xs text-foreground-subtlest">{tokens} tokens</span> : null}
      <Button
        size="xs"
        variant="ghost"
        data-testid="second-look-dismiss"
        onClick={() => void service.dismissNote({ noteId: note.id }).catch((error: unknown) => logger.warn("[second-look] dismiss failed", error))}
      >
        Dismiss
      </Button>
    </div>
  );
}

/**
 * The second opinion of a finished task (specs/second-look.md, "Second opinion"): the checker's disagreements next to the
 * result, whether the checker is from a different model family, and the project's pass rate. A demoted checker's opinion is
 * collapsed. Rating it useful or a false alarm updates that rate.
 */
export function SecondOpinionNote({ service, opinion }: { service: ISecondLookService; opinion: SecondOpinionView }) {
  const [open, setOpen] = useState(!opinion.demoted);
  const rate = opinion.passRate === null ? "not rated yet" : `${Math.round(opinion.passRate * 100)}% useful over ${opinion.rated} ratings`;
  const family = opinion.differentFamily
    ? `${opinion.checkerFamily} checking ${opinion.workingFamily}`
    : "same or unknown model family: not an independent check";
  const rate_ = (rating: "useful" | "false-alarm") =>
    void service.rateOpinion({ opinionId: opinion.id, rating }).catch((error: unknown) => logger.warn("[second-opinion] rating failed", error));
  return (
    <div className="mb-2 rounded-lg border border-border bg-card px-3 py-2" role="status" data-testid="second-opinion" data-demoted={opinion.demoted ? "true" : "false"}>
      <div className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
        <span className="rounded bg-tag px-1.5">Second opinion · {opinion.checkerModelId}</span>
        <span data-testid="second-opinion-family">{family}</span>
        <span data-testid="second-opinion-rate">{rate}</span>
        {opinion.demoted ? (
          <Button size="xs" variant="ghost" data-testid="second-opinion-toggle" onClick={() => setOpen((value) => !value)}>
            {open ? "Hide (weak checker)" : "Show (weak checker)"}
          </Button>
        ) : null}
      </div>
      {open ? (
        <ul className="mt-1 list-disc pl-5 text-ui-sm text-foreground" data-testid="second-opinion-disagreements">
          {opinion.disagreements.map((text) => (
            <li key={text}>{text}</li>
          ))}
        </ul>
      ) : null}
      <div className="mt-1 flex gap-2">
        {opinion.rating ? (
          <span className="text-ui-xs text-foreground-subtlest" data-testid="second-opinion-rated">{opinion.rating === "useful" ? "Rated useful" : "Rated false alarm"}</span>
        ) : (
          <>
            <Button size="xs" variant="ghost" data-testid="second-opinion-useful" onClick={() => rate_("useful")}>Useful</Button>
            <Button size="xs" variant="ghost" data-testid="second-opinion-false-alarm" onClick={() => rate_("false-alarm")}>False alarm</Button>
          </>
        )}
      </div>
    </div>
  );
}
