// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Inline raster image gallery for MCP tool calls that return `type: "image"` blocks
// (specs/mcp-image-results.md). Click any thumbnail to open ImagePreviewDialog.
import { useMemo, useState } from "react";
import {
  ImagePreviewDialog,
  type ImagePreviewDialogItem,
} from "@/components/ai-elements/image-preview-dialog.js";
import type { McpResultImageItem } from "./mcpResultModel.js";

export function McpResultImageGallery({ images }: { images: readonly McpResultImageItem[] }) {
  const [lightbox, setLightbox] = useState<{ open: boolean; index: number }>({ open: false, index: 0 });
  const dialogItems = useMemo<ImagePreviewDialogItem[]>(
    () =>
      images.map((image, index) => ({
        alt: image.alt,
        filename: `mcp-image-${index + 1}.${image.mediaType.split("/")[1] ?? "png"}`,
        src: image.dataUrl,
        mediaType: image.mediaType,
      })),
    [images],
  );

  if (images.length === 0) return null;

  return (
    <div className="flex flex-wrap gap-2" data-testid="mcp-result-images">
      {images.map((image, index) => (
        <button
          key={`${image.mediaType}-${index}`}
          type="button"
          className="block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-border bg-card"
          aria-label={`Open ${image.alt}`}
          data-testid="mcp-result-image-trigger"
          onClick={() => setLightbox({ open: true, index })}
        >
          <img
            src={image.dataUrl}
            alt={image.alt}
            className="max-h-56 max-w-[min(100%,22rem)] object-contain"
            data-testid="mcp-result-image"
          />
        </button>
      ))}
      <ImagePreviewDialog
        dialogTestId="mcp-result-image-lightbox"
        open={lightbox.open}
        onOpenChange={(open) => setLightbox((current) => ({ ...current, open }))}
        items={dialogItems}
        initialIndex={lightbox.index}
      />
    </div>
  );
}
