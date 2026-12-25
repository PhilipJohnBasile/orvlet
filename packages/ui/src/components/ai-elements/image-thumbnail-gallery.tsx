"use client";

import type { ComponentProps } from "react";
import { cn } from "@/components/lib/utils.js";

export const imageThumbnailTriggerClassName =
  "my-4 block w-fit max-w-[min(100%,30rem)] cursor-zoom-in overflow-hidden rounded-xl outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

export const imageThumbnailClassName =
  "h-auto max-h-[30rem] w-auto max-w-full rounded-xl border border-border bg-background object-contain";

export function ImageThumbnailGallery({
  children,
  className,
  grouped = true,
  ...props
}: ComponentProps<"div"> & { grouped?: boolean }) {
  return (
    <div
      className={cn(
        grouped
          ? "my-4 grid grid-cols-1 gap-2 [&>[data-image-thumbnail-trigger]]:my-0 [&>[data-image-thumbnail-trigger]]:h-32 [&>[data-image-thumbnail-trigger]]:w-full [&>[data-image-thumbnail-trigger]]:max-w-none [&>[data-image-thumbnail-trigger]>img]:size-full [&>[data-image-thumbnail-trigger]>img]:max-h-none [&>[data-image-thumbnail-trigger]>img]:object-cover [&>[data-markdown-image-container]]:my-0 [&>[data-markdown-image-container]]:w-full [&>[data-markdown-image-container]]:max-w-none [&_[data-markdown-image-container]>[data-image-thumbnail-trigger]]:h-32 [&_[data-markdown-image-container]>[data-image-thumbnail-trigger]]:w-full [&_[data-markdown-image-container]>[data-image-thumbnail-trigger]]:max-w-none [&_[data-markdown-image-container]>[data-image-thumbnail-trigger]>img]:size-full [&_[data-markdown-image-container]>[data-image-thumbnail-trigger]>img]:max-h-none [&_[data-markdown-image-container]>[data-image-thumbnail-trigger]>img]:object-cover sm:grid-cols-2 md:flex md:flex-wrap md:[&>[data-image-thumbnail-trigger]]:h-44 md:[&>[data-image-thumbnail-trigger]]:w-auto md:[&>[data-image-thumbnail-trigger]]:shrink-0 md:[&>[data-image-thumbnail-trigger]>img]:h-44 md:[&>[data-image-thumbnail-trigger]>img]:w-auto md:[&>[data-image-thumbnail-trigger]>img]:max-w-none md:[&>[data-markdown-image-container]]:w-auto md:[&>[data-markdown-image-container]]:shrink-0 md:[&_[data-markdown-image-container]>[data-image-thumbnail-trigger]]:h-44 md:[&_[data-markdown-image-container]>[data-image-thumbnail-trigger]]:w-auto md:[&_[data-markdown-image-container]>[data-image-thumbnail-trigger]>img]:h-44 md:[&_[data-markdown-image-container]>[data-image-thumbnail-trigger]>img]:w-auto md:[&_[data-markdown-image-container]>[data-image-thumbnail-trigger]>img]:max-w-none"
          : "contents",
        className,
      )}
      {...props}
    >
      {children}
    </div>
  );
}
