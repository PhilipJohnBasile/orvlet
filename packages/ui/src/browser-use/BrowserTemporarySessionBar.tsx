// The temporary signed-out session bar (specs/browser-use.md, "Temporary signed-out sessions"):
// the session's actual storage guarantees and the explicit "End session" action. The guarantees
// state storage isolation only — a temporary session promises no network anonymity.
import { EyeOffIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";

export const TEMPORARY_SESSION_GUARANTEES_TEXT =
  "Cookies, sign-ins and site storage stay in this temporary session and are discarded when it ends. " +
  "Downloads you save are kept. This does not hide your network activity from sites or your network provider.";

export function BrowserTemporarySessionBar({
  kind,
  onEnd,
  onPromoteSignIns,
}: {
  /** A task-shared session names the task in its label; a window session does not. */
  kind: "window" | "task";
  onEnd: () => void;
  /** The separate explicit choice that keeps the session's sign-ins (cookies only). */
  onPromoteSignIns: () => void;
}): React.JSX.Element {
  return (
    <div
      role="note"
      data-testid="browser-temporary-session-bar"
      className="flex min-w-0 items-center gap-2 border-b border-border bg-muted/40 px-3 py-1.5"
    >
      <EyeOffIcon aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
      <span
        data-testid="browser-temporary-session-badge"
        className="shrink-0 rounded-full border border-border px-2 py-0.5 text-ui-sm font-medium text-foreground"
      >
        {kind === "task" ? "Temporary session (shared with this task)" : "Temporary session"}
      </span>
      <span
        className="min-w-0 flex-1 truncate text-ui-sm text-muted-foreground"
        data-testid="browser-temporary-session-guarantees"
      >
        {TEMPORARY_SESSION_GUARANTEES_TEXT}
      </span>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="shrink-0"
        data-testid="browser-promote-temporary-signins"
        onClick={onPromoteSignIns}
      >
        Keep sign-ins
      </Button>
      <Button
        type="button"
        size="sm"
        variant="outline"
        className="shrink-0"
        data-testid="browser-end-temporary-session"
        onClick={onEnd}
      >
        End session
      </Button>
    </div>
  );
}
