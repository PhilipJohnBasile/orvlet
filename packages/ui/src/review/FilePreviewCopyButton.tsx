// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Copy button for file previews with bounded text slicing and visual confirmation state
// (specs/forge-files-worktree-dx.md, DESIGN.md semantic tokens).
import { useEffect, useRef, useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";

export const FILE_PREVIEW_COPY_MAX_CHARS = 256 * 1024;
const DEFAULT_RESET_DELAY_MS = 2_000;

export interface PreparedPreviewCopyText {
  text: string;
  truncated: boolean;
  originalLength: number;
}

/**
 * Prepares file preview text for clipboard copy, bounding oversized payloads cleanly so the
 * renderer never stalls on huge strings.
 */
export function prepareFilePreviewCopyText(
  content: string,
  maxChars: number = FILE_PREVIEW_COPY_MAX_CHARS,
): PreparedPreviewCopyText {
  const safeMax = Math.max(1, Math.floor(maxChars));
  if (content.length <= safeMax) {
    return { text: content, truncated: false, originalLength: content.length };
  }
  return {
    text: content.slice(0, safeMax),
    truncated: true,
    originalLength: content.length,
  };
}

export function FilePreviewCopyButton({
  content,
  fileName,
  disabled = false,
  maxChars = FILE_PREVIEW_COPY_MAX_CHARS,
  resetDelayMs = DEFAULT_RESET_DELAY_MS,
  onWriteClipboard,
  className,
  labelClassName,
}: {
  content: string | null | undefined;
  fileName?: string;
  disabled?: boolean;
  maxChars?: number;
  resetDelayMs?: number;
  onWriteClipboard?: (text: string) => Promise<void>;
  className?: string;
  labelClassName?: string;
}) {
  const [status, setStatus] = useState<"idle" | "copied" | "copied-bounded" | "failed">("idle");
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setStatus("idle");
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [content, fileName]);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  if (typeof content !== "string" || content.length === 0) return null;

  const handleCopy = async () => {
    const prepared = prepareFilePreviewCopyText(content, maxChars);
    const writer =
      onWriteClipboard ??
      (async (text: string) => {
        if (!navigator.clipboard?.writeText) {
          throw new Error("Clipboard is unavailable.");
        }
        await navigator.clipboard.writeText(text);
      });
    try {
      await writer(prepared.text);
      setStatus(prepared.truncated ? "copied-bounded" : "copied");
    } catch {
      setStatus("failed");
    }
    if (timerRef.current !== null) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setStatus("idle");
      timerRef.current = null;
    }, resetDelayMs);
  };

  const copied = status === "copied" || status === "copied-bounded";
  const label =
    status === "copied-bounded"
      ? "Copied preview"
      : status === "copied"
        ? "Copied"
        : status === "failed"
          ? "Copy failed"
          : "Copy";
  const targetTitle = fileName ? `Copy ${fileName}` : "Copy file preview";

  return (
    <span className={cn("inline-flex shrink-0 items-center", className)}>
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={disabled}
        data-testid="file-preview-copy-button"
        data-copy-status={status}
        aria-label={copied ? `Copied ${fileName ?? "file preview"}` : targetTitle}
        title={targetTitle}
        className="h-7 shrink-0 gap-1.5 rounded-lg px-2 text-ui-sm text-foreground-subtle hover:text-foreground"
        onClick={() => void handleCopy()}
      >
        {copied ? (
          <CheckIcon className="size-3.5 text-success" aria-hidden="true" />
        ) : (
          <CopyIcon className="size-3.5" aria-hidden="true" />
        )}
        <span className={labelClassName}>{label}</span>
      </Button>
      <span className="sr-only" role="status" aria-live="polite" data-testid="file-preview-copy-status">
        {status === "copied"
          ? "Copied file content to clipboard."
          : status === "copied-bounded"
            ? "Copied bounded file preview text to clipboard."
            : status === "failed"
              ? "Could not copy file content."
              : ""}
      </span>
    </span>
  );
}
