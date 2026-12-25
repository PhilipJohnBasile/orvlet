// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { Osc7577ResumeHandoffTarget } from "./terminalOsc7577Resume.js";

export function TerminalOsc7577ResumeBanner({
  target,
  onResume,
  onDismiss,
}: {
  target: Osc7577ResumeHandoffTarget;
  onResume: (target: Osc7577ResumeHandoffTarget) => void;
  onDismiss: () => void;
}) {
  const restrictionCount = target.toolRestrictions.length;
  const restrictionSummary =
    restrictionCount > 0
      ? ` · ${restrictionCount} tool ${restrictionCount === 1 ? "restriction" : "restrictions"}`
      : "";

  return (
    <div
      role="status"
      aria-live="polite"
      aria-label={`Terminal session resume available for ${target.sessionId}`}
      data-testid="terminal-osc7577-resume-banner"
      data-osc7577-session={target.sessionId}
      data-osc7577-profile={target.profile}
      className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-3 py-1.5 text-ui-xs text-foreground"
    >
      <span className="min-w-0 truncate">
        Terminal offered session resume for{" "}
        <strong className="font-medium font-mono">{target.sessionId}</strong>{" "}
        <span className="text-foreground-subtle">
          (profile {target.profile}
          {restrictionSummary})
        </span>
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          data-testid="terminal-osc7577-resume-accept"
          className="rounded border border-border bg-background px-2 py-0.5 text-ui-xs font-medium text-foreground transition-colors hover:bg-surface-hover motion-reduce:transition-none"
          onClick={() => onResume(target)}
        >
          Resume session
        </button>
        <button
          type="button"
          data-testid="terminal-osc7577-resume-dismiss"
          className="rounded border border-border px-2 py-0.5 text-ui-xs text-foreground-subtle transition-colors hover:bg-surface-hover hover:text-foreground motion-reduce:transition-none"
          onClick={onDismiss}
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}
