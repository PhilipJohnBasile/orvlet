// A run the user stopped (or that failed, including on a usage limit) with nothing queued: an empty
// composer offers Continue, which sends one ordinary follow-up so the task carries on from where it
// stopped (row 3134; specs/queued-prompts.md, "Held queue"). Nothing is replayed. When the latest turn
// failed, its in-transcript notice carries Continue instead and this banner is not shown
// (specs/failed-turn-notice.md, "One recovery block").
import { memo } from "react";
import type { ConversationRow } from "@orvlet/shared/orvlet-protocol-v4";
import { CirclePlayIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export const STOPPED_RUN_CONTINUE_TEXT = "Please continue from where you stopped.";

/**
 * True when the latest turn in the loaded window is a failed agent turn that the transcript renders as a
 * turn (not a marker-only timeline entry), which is when its failure notice with the recovery actions is on
 * screen. Linear in the loaded window; the caller memoizes it on the window.
 */
export function latestTurnShowsFailureNotice(rows: readonly ConversationRow[] | undefined): boolean {
  if (!rows || rows.length === 0) return false;
  let header: Extract<ConversationRow, { kind: "turnHeader" }> | undefined;
  for (let index = rows.length - 1; index >= 0 && !header; index -= 1) {
    const row = rows[index];
    if (row?.kind === "turnHeader") header = row;
  }
  if (!header || header.state !== "failed" || header.executionKind === "controlOnly") return false;
  const turnId = header.turnId;
  // Mirrors the render units' marker-only rule: no prompt and nothing but timeline markers renders no notice.
  let markers = 0;
  let others = 0;
  for (const row of rows) {
    if (row.turnId !== turnId || row.kind === "turnHeader") continue;
    if (row.kind === "userInput") return true;
    if (row.kind === "timelineMarker") markers += 1;
    else others += 1;
  }
  return !(markers > 0 && others === 0);
}

export const StoppedRunContinueBanner = memo(function StoppedRunContinueBanner({
  failed,
  busy,
  onContinue,
}: {
  failed: boolean;
  busy: boolean;
  onContinue: () => void;
}) {
  const { intl } = useOrvletIntl();
  return (
    <div
      role="status"
      data-testid="stopped-run-continue-banner"
      className="mb-3 flex w-full shrink-0 items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-ui-base text-foreground backdrop-blur-md"
    >
      <CirclePlayIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
      <p className="min-w-0 flex-1 text-foreground-subtle">
        {intl.formatMessage({ id: failed ? "chat.stoppedRun.failed" : "chat.stoppedRun.stopped" })}
      </p>
      <Button type="button" size="sm" disabled={busy} onClick={onContinue} data-testid="stopped-run-continue">
        {intl.formatMessage({ id: "chat.stoppedRun.continue" })}
      </Button>
    </div>
  );
});
