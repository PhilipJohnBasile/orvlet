// The recap card above the composer (specs/session-recap.md).
import { XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { formatSessionRecap, type SessionRecap } from "./sessionRecap.js";

export type SessionRecapView = { kind: "recap"; recap: SessionRecap } | { kind: "nothing"; since: number | null };

export function formatRecapTime(epochMs: number): string {
  const date = new Date(epochMs);
  const sameDay = new Date().toDateString() === date.toDateString();
  return sameDay
    ? date.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })
    : date.toLocaleString("en-US", { dateStyle: "medium", timeStyle: "short" });
}

export function SessionRecapCard({
  view,
  onDismiss,
  onTurnOffAutomatic,
  automaticEnabled,
  formatTime = formatRecapTime,
}: {
  view: SessionRecapView;
  onDismiss: () => void;
  onTurnOffAutomatic: () => void;
  automaticEnabled: boolean;
  formatTime?: (epochMs: number) => string;
}) {
  const lines =
    view.kind === "recap"
      ? formatSessionRecap(view.recap, formatTime)
      : {
          heading:
            view.since === null
              ? "No earlier visit to this task is recorded on this Mac."
              : `Nothing new since you last looked at ${formatTime(view.since)}.`,
          facts: [] as string[],
        };
  return (
    <section
      aria-label="Session recap"
      data-session-recap=""
      className="mx-auto mb-2 flex w-full max-w-3xl items-start gap-2 rounded-xl border border-card-border bg-card px-3 py-2"
    >
      <div className="min-w-0 flex-1 space-y-0.5">
        <p className="text-ui-base font-medium text-foreground">{lines.heading}</p>
        {lines.facts.length > 0 ? <p className="text-ui-sm text-foreground-subtle">{lines.facts.join(" · ")}</p> : null}
        {"latest" in lines && lines.latest ? (
          <p className="truncate text-ui-sm text-foreground-subtle" title={lines.latest}>
            Latest: {lines.latest}
          </p>
        ) : null}
        {"waiting" in lines && lines.waiting ? <p className="text-ui-sm font-medium text-foreground">{lines.waiting}</p> : null}
        {automaticEnabled ? (
          <Button size="xs" variant="link" className="px-0 text-foreground-subtle" onClick={onTurnOffAutomatic}>
            Turn off automatic recaps
          </Button>
        ) : null}
      </div>
      <Button size="icon-sm" variant="ghost" aria-label="Dismiss recap" onClick={onDismiss}>
        <XIcon aria-hidden="true" />
      </Button>
    </section>
  );
}
