// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { ComponentProps } from "react";
import { cn } from "../lib/utils.js";

/** A skeleton stays invisible for this long, so reads that finish quickly never flash a placeholder. */
export const SKELETON_GRACE_MS = 300;
/** Then it fades in over this long. */
export const SKELETON_FADE_MS = 150;

/**
 * Sized placeholder for a content region that is loading (specs/loading-skeleton.md). Give it the
 * size of the content it stands for. Single controls use a spinner instead.
 */
function Skeleton({ className, style, ...props }: ComponentProps<"div">) {
  return (
    <div
      aria-hidden="true"
      data-slot="skeleton"
      className={cn("orvlet-skeleton rounded-md bg-surface-hover", className)}
      style={{ animationDelay: `${SKELETON_GRACE_MS}ms`, animationDuration: `${SKELETON_FADE_MS}ms`, ...style }}
      {...props}
    />
  );
}

/** A labelled stack of skeleton lines (widths in percent) for a loading content region. */
function SkeletonLines({ widths, label, className, ...props }: { widths: readonly number[]; label: string } & ComponentProps<"div">) {
  return (
    <div role="status" aria-label={label} className={cn("flex flex-col gap-1.5", className)} {...props}>
      {widths.map((width, index) => (
        <Skeleton key={index} className="h-4" style={{ width: `${width}%` }} />
      ))}
    </div>
  );
}

export { Skeleton, SkeletonLines };
