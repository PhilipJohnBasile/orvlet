// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The card shown instead of a Git LFS pointer's text in file and diff views (specs/git-lfs-pointer-card.md).
import { DatabaseIcon } from "lucide-react";
import { formatLfsSize, parseLfsPointer, type LfsPointer } from "@/lfs/lfsPointer.js";

export const TID_LFS_POINTER_CARD = "lfs-pointer-card";

export function LfsPointerCard({ pointer, fileName, label }: { pointer: LfsPointer; fileName: string; label?: string }) {
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border bg-muted/40 px-3 py-2" data-testid={TID_LFS_POINTER_CARD} data-oid={pointer.oid}>
      <div className="flex items-center gap-2 text-ui-base font-medium text-foreground">
        <DatabaseIcon className="size-4 shrink-0" />
        <span>Stored in Git LFS</span>
        {label ? <span className="text-ui-sm font-normal text-foreground-subtle">({label})</span> : null}
      </div>
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 text-ui-sm">
        <dt className="text-foreground-subtle">File</dt>
        <dd className="truncate" title={fileName}>{fileName}</dd>
        <dt className="text-foreground-subtle">Size</dt>
        <dd data-testid="lfs-pointer-size">{formatLfsSize(pointer.size)}</dd>
        <dt className="text-foreground-subtle">Object id</dt>
        <dd className="break-all font-mono" data-testid="lfs-pointer-oid">{pointer.oid}</dd>
      </dl>
      <p className="text-ui-sm text-foreground-subtle">
        This checkout holds the pointer, not the file. Run <code>git lfs pull</code> to download it.
      </p>
    </div>
  );
}

export interface LfsPointerSides {
  before: LfsPointer | null;
  after: LfsPointer | null;
}

/** The pointer sides of a diff when every side that exists is a pointer; otherwise null (show the text diff). */
export function lfsPointerSides(beforeContent: string | null | undefined, afterContent: string | null | undefined): LfsPointerSides | null {
  const before = parseLfsPointer(beforeContent);
  const after = parseLfsPointer(afterContent);
  if (before === null && after === null) return null;
  if (beforeContent != null && before === null) return null;
  if (afterContent != null && after === null) return null;
  return { before, after };
}

/** One card per side in a diff (specs/git-lfs-pointer-card.md). */
export function LfsPointerDiff({ sides, fileName }: { sides: LfsPointerSides; fileName: string }) {
  return (
    <div className="flex flex-col gap-2 px-2 pb-2" data-testid="git-lfs-pointer-diff">
      {sides.before ? <LfsPointerCard pointer={sides.before} fileName={fileName} label={sides.after ? "before" : "removed"} /> : null}
      {sides.after ? <LfsPointerCard pointer={sides.after} fileName={fileName} label={sides.before ? "after" : "added"} /> : null}
    </div>
  );
}
