// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Inline status banner for non-blocking send while composer attachments upload.

import { memo } from "react";
import { AlertCircleIcon, Loader2Icon, XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";

export const PendingUploadSendBanner = memo(function PendingUploadSendBanner({
  waiting,
  remainingCount,
  failureError,
  onCancelPendingSend,
  onDismissError,
  className,
}: {
  waiting: boolean;
  remainingCount: number;
  failureError: string | null;
  onCancelPendingSend: () => void;
  onDismissError: () => void;
  className?: string;
}) {
  if (!waiting && !failureError) return null;

  if (waiting) {
    return (
      <div
        role="status"
        data-testid="pending-upload-send-banner"
        className={cn(
          "flex items-center justify-between gap-2 rounded-lg border border-border bg-surface-subtle px-3 py-1.5 text-ui-xs text-foreground",
          className,
        )}
      >
        <div className="flex min-w-0 items-center gap-2">
          <Loader2Icon className="size-3.5 shrink-0 animate-spin text-primary" aria-hidden="true" />
          <span className="truncate">
            Sending automatically once {remainingCount}{" "}
            {remainingCount === 1 ? "attachment finishes" : "attachments finish"} uploading…
          </span>
        </div>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={onCancelPendingSend}
          data-testid="pending-upload-send-cancel"
          className="h-6 shrink-0 px-2 text-ui-xs"
        >
          Cancel send
        </Button>
      </div>
    );
  }

  return (
    <div
      role="alert"
      data-testid="pending-upload-send-error"
      className={cn(
        "flex items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-1.5 text-ui-xs text-destructive",
        className,
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <AlertCircleIcon className="size-3.5 shrink-0" aria-hidden="true" />
        <span className="min-w-0 break-words">{failureError}</span>
      </div>
      <button
        type="button"
        onClick={onDismissError}
        aria-label="Dismiss upload send error"
        data-testid="pending-upload-send-dismiss-error"
        className="shrink-0 rounded p-0.5 hover:bg-destructive/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
      >
        <XIcon className="size-3.5" aria-hidden="true" />
      </button>
    </div>
  );
});
