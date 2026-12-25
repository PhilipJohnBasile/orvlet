// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The files the review comments are about (specs/review-feedback.md, "Files"): a flag per file
// (accent while an unsent draft is open, muted once only sent comments remain) and, for a file whose
// comments are all resolved, a Done tick that removes it from the list.
import { useCallback, useState } from "react";
import { Checkbox } from "@/components/ui/checkbox.js";
import type { ReviewFileSummary } from "@/lib/reviewComments.js";

const STORAGE_PREFIX = "orvlet-review-files-done:";

function storageFor(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

/** The files the viewer ticked Done for a task; a per-viewer convenience kept in browser storage. */
export function useReviewFilesDone(taskId: string | null | undefined) {
  const key = `${STORAGE_PREFIX}${taskId ?? ""}`;
  const [done, setDone] = useState<ReadonlySet<string>>(() => {
    try {
      const raw = storageFor()?.getItem(key);
      const parsed: unknown = raw ? JSON.parse(raw) : [];
      return new Set(Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : []);
    } catch {
      return new Set();
    }
  });
  const markDone = useCallback(
    (path: string) => {
      setDone((current) => {
        const next = new Set(current).add(path);
        try {
          storageFor()?.setItem(key, JSON.stringify([...next].slice(-500)));
        } catch {
          // Not remembered across reloads.
        }
        return next;
      });
    },
    [key],
  );
  return { done, markDone };
}

export function ReviewFilesList({
  files,
  onDone,
  onSelectFile,
}: {
  files: readonly ReviewFileSummary[];
  onDone: (path: string) => void;
  onSelectFile?: (path: string) => void;
}) {
  if (files.length === 0) return null;
  return (
    <section className="space-y-1" aria-label="Files" data-testid="review-files">
      <h3 className="text-ui-sm font-medium text-foreground-subtle">{`Files (${files.length})`}</h3>
      <ul className="space-y-1">
        {files.map((file) => (
          <li key={file.path} className="flex min-w-0 items-center gap-2 text-ui-sm" data-testid="review-file" data-review-flag={file.flag}>
            <span
              aria-hidden="true"
              className={`size-2 shrink-0 rounded-full ${file.flag === "draft" ? "bg-primary" : file.flag === "sent" ? "bg-foreground-subtlest" : "border border-border"}`}
            />
            {onSelectFile ? (
              <button
                type="button"
                data-testid="review-file-link"
                className="min-w-0 flex-1 truncate rounded-sm text-left font-mono text-primary hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                onClick={() => onSelectFile(file.path)}
                title={`Jump to ${file.path}`}
              >
                {file.path}
              </button>
            ) : (
              <span className="min-w-0 flex-1 truncate font-mono text-foreground">{file.path}</span>
            )}
            <span className="shrink-0 text-foreground-subtle">
              {file.flag === "draft" ? "Draft" : file.flag === "sent" ? "Sent" : "Resolved"}
            </span>
            {file.fullyResolved ? (
              <label className="flex shrink-0 cursor-pointer items-center gap-1 text-foreground-subtle">
                <Checkbox checked={false} data-testid="review-file-done" onCheckedChange={() => onDone(file.path)} />
                Done
              </label>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}
