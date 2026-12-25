import React from "react";
import type { WebSocketConnectionCloseEvent } from "@orvlet/client";

export interface WebBootstrapErrorScreenProps {
  message: string;
  title?: string;
  onRetry?: () => void;
}

export function formatWebSocketDisconnectMessage(event: WebSocketConnectionCloseEvent): string {
  const detail = event.reason ? `${event.reason} (${event.code})` : `code ${event.code}`;
  return `Disconnected from the Orvlet server (${detail}).`;
}

export function WebBootstrapErrorScreen({
  message,
  title = "Web bootstrap failed",
  onRetry = () => {
    window.location.reload();
  },
}: WebBootstrapErrorScreenProps) {
  return (
    <div className="h-dvh min-h-dvh w-screen bg-background text-foreground">
      <div className="mx-auto flex h-full w-full max-w-lg items-center px-4">
        <section className="w-full rounded-xl border border-card-border bg-card p-5">
          <div className="flex items-center gap-3">
            <span className="size-2 rounded-full bg-destructive" />
            <h1 className="text-ui-lg font-medium">{title}</h1>
          </div>
          <p className="mt-2 break-all text-ui-base/relaxed text-foreground-subtle">{message}</p>
          <button
            type="button"
            className="mt-4 rounded-lg border border-border bg-surface px-3 py-2 text-ui-base text-foreground-subtle hover:bg-surface-hover"
            onClick={onRetry}
          >
            Retry
          </button>
        </section>
      </div>
    </div>
  );
}
