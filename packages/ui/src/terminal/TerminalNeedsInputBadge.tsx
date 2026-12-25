import { cn } from "@/components/lib/utils.js";
import { usePendingTerminalAgentNotifications } from "@/terminal/terminalAgentNotifications.js";

export function TerminalNeedsInputBadge({
  sessionId,
  variant,
  className,
}: {
  sessionId: string;
  variant: "pane" | "tab";
  className?: string;
}) {
  const pendingSessions = usePendingTerminalAgentNotifications();
  if (!pendingSessions.has(sessionId)) return null;

  if (variant === "tab") {
    return (
      <span
        data-terminal-needs-input="tab"
        title="Needs input"
        role="img"
        aria-label="Needs input"
        className={cn("mx-1 inline-flex size-2 shrink-0 rounded-full bg-warning", className)}
      >
        <span className="sr-only">Needs input</span>
      </span>
    );
  }

  return (
    <div className="flex h-6 shrink-0 items-center justify-end border-b border-border px-2">
      <span
        data-terminal-needs-input="pane"
        title="Needs input"
        role="status"
        aria-label="Needs input"
        className={cn(
          "pointer-events-none inline-flex items-center rounded-full border border-warning/40 bg-warning/10 px-2 py-0.5 text-ui-xs text-warning",
          className,
        )}
      >
        Needs input
      </span>
    </div>
  );
}
