// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { PendingOsc52ClipboardRequest } from "./osc52ClipboardGuard.js";

function formatBytes(byteLength: number): string {
  if (byteLength < 1024) return `${byteLength} B`;
  return `${(byteLength / 1024).toFixed(1)} KiB`;
}

export function TerminalOsc52ConsentBanner({
  request,
  onAllowOnce,
  onAlwaysAllow,
  onDenyOnce,
  onAlwaysDeny,
}: {
  request: PendingOsc52ClipboardRequest;
  onAllowOnce: () => void;
  onAlwaysAllow: () => void;
  onDenyOnce: () => void;
  onAlwaysDeny: () => void;
}) {
  return (
    <div
      role="region"
      aria-label="Remote SSH clipboard access request"
      data-testid="terminal-osc52-consent-banner"
      data-osc52-host={request.hostId}
      className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface px-3 py-1.5 text-ui-xs text-foreground"
    >
      <span className="min-w-0 truncate">
        Remote SSH host <strong className="font-medium">{request.hostId}</strong> requested clipboard access (OSC 52,{" "}
        {formatBytes(request.byteLength)}).
      </span>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          data-testid="terminal-osc52-allow-once"
          className="rounded border border-border bg-background px-2 py-0.5 text-ui-xs text-foreground hover:bg-surface-hover"
          onClick={onAllowOnce}
        >
          Allow once
        </button>
        <button
          type="button"
          data-testid="terminal-osc52-allow-always"
          className="rounded border border-border bg-background px-2 py-0.5 text-ui-xs font-medium text-foreground hover:bg-surface-hover"
          onClick={onAlwaysAllow}
        >
          Always allow
        </button>
        <button
          type="button"
          data-testid="terminal-osc52-deny-once"
          className="rounded border border-border px-2 py-0.5 text-ui-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          onClick={onDenyOnce}
        >
          Deny once
        </button>
        <button
          type="button"
          data-testid="terminal-osc52-deny-always"
          className="rounded border border-border px-2 py-0.5 text-ui-xs text-muted-foreground hover:bg-surface-hover hover:text-foreground"
          onClick={onAlwaysDeny}
        >
          Always deny
        </button>
      </div>
    </div>
  );
}
