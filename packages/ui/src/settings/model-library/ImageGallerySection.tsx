// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { Loader2Icon } from "lucide-react";
import type { EngineImageEntry, EngineImageOptions } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { GalleryCard } from "./ImageGalleryCard.js";
import { ImageOptionUnavailable } from "./ImageModelOptionControls.js";

/** The images folder's gallery with Show more (specs/orvlet-engine-images.md, "Images panel"). */
export function ImageGallerySection({ images, shown, onShowMore, imageModel, imageOptions, editingOffered, onEdit }: {
  images: readonly EngineImageEntry[] | null;
  shown: number;
  onShowMore: () => void;
  imageModel?: string | undefined;
  imageOptions?: EngineImageOptions | undefined;
  editingOffered: boolean;
  onEdit: (image: EngineImageEntry) => void;
}) {
  return (
    <div className="space-y-2">
      <h3 className="text-ui-sm font-medium text-foreground">Gallery</h3>
      {imageModel && !editingOffered ? <ImageOptionUnavailable kind="edit" options={imageOptions} /> : null}
      {images === null ? (
        <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
          <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
          Reading the images folder…
        </p>
      ) : images.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="images-gallery-empty">
          No images yet.
        </p>
      ) : (
        <>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(12rem,1fr))] gap-3" data-testid="images-gallery">
            {images.slice(0, shown).map((image) => (
              <GalleryCard key={image.id} image={image} onEdit={imageModel && editingOffered ? () => onEdit(image) : undefined} />
            ))}
          </div>
          {images.length > shown ? (
            <Button type="button" size="sm" variant="ghost" onClick={onShowMore}>
              Show more ({images.length - shown})
            </Button>
          ) : null}
        </>
      )}
    </div>
  );
}
