// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Workspace-confined inline image thumbnail for completed `Read` tool rows targeting image files
// (specs/orvlet-engine-images.md). Clicking opens ImagePreviewDialog with Copy/Save/Reveal actions.
import { CopyIcon, DownloadIcon, FolderOpenIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { ImagePreviewDialog } from "@/components/ai-elements/image-preview-dialog.js";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import {
  copyMediaImageToClipboard,
  revealLocalMediaFile,
  saveMediaSourceFile,
} from "@/lib/mediaFileActions.js";
import { logger } from "@/logger.js";
import { absoluteImagePath } from "./generateImageView.js";

export function ReadImagePreview({
  path,
  fileName,
  workspacePath,
}: {
  path: string;
  fileName: string;
  workspacePath: string;
}) {
  const services = useOptionalServices();
  const platform = useOptionalPlatform();
  const resolvedPath = absoluteImagePath(path, workspacePath);
  const [src, setSrc] = useState<string | null>(null);
  const [mediaType, setMediaType] = useState<string>("image/png");
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    setSrc(null);
    setFailed(false);
    if (!resolvedPath || !services) return;
    let disposed = false;
    services.fileService
      .readMediaPreview({ path: resolvedPath, withinRoot: workspacePath })
      .then((preview) => {
        if (disposed) return;
        setMediaType(preview.mediaType);
        setSrc(`data:${preview.mediaType};base64,${preview.dataBase64}`);
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setFailed(true);
        logger.warn("[ReadToolCallBlock] Image preview failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      disposed = true;
    };
  }, [resolvedPath, services, workspacePath]);

  if (!services || !resolvedPath) return null;
  if (failed) {
    return (
      <p className="pl-6 text-ui-xs text-foreground-subtle" data-testid="read-image-preview-error">
        Image preview unavailable.
      </p>
    );
  }
  if (!src) {
    return (
      <p className="pl-6 text-ui-xs text-foreground-subtle" data-testid="read-image-preview-loading">
        Loading image preview…
      </p>
    );
  }

  return (
    <div className="space-y-1.5 pl-6 pt-1" data-testid="read-image-preview">
      <button
        type="button"
        className="block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-border bg-card"
        aria-label={`Open ${fileName}`}
        onClick={() => setOpen(true)}
      >
        <img
          src={src}
          alt={fileName}
          className="max-h-56 max-w-[min(100%,24rem)] object-contain"
          data-testid="read-image-preview-img"
        />
      </button>
      <div className="flex flex-wrap items-center gap-1">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label="Copy image"
          onClick={() => void copyMediaImageToClipboard(src)}
        >
          <CopyIcon className="size-3.5" />
          Copy
        </Button>
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={`Save ${fileName}`}
          onClick={() => void saveMediaSourceFile({ src, suggestedName: fileName, mediaType }, platform)}
        >
          <DownloadIcon className="size-3.5" />
          Save…
        </Button>
        {platform?.localFileAction ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={`Reveal ${fileName}`}
            onClick={() => void revealLocalMediaFile(resolvedPath, platform)}
          >
            <FolderOpenIcon className="size-3.5" />
            Reveal
          </Button>
        ) : null}
      </div>
      <ImagePreviewDialog
        dialogTestId="read-image-lightbox"
        open={open}
        onOpenChange={setOpen}
        items={[{ alt: fileName, filename: fileName, src, mediaType }]}
        initialIndex={0}
      />
    </div>
  );
}
