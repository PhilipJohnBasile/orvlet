// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Workspace-confined inline audio and video player for local Markdown media embeds
// (`![Voice](audio.wav)`, `![Clip](demo.mp4)`). Uses `fileService.readMediaPreview` with
// `withinRoot` enforcement so workspace escapes and symlinks outside the workspace fail closed.
import type { MediaPreviewFormat } from "@orvlet/shared";
import { DownloadIcon, FilmIcon, FolderOpenIcon, Maximize2Icon, Volume2Icon } from "lucide-react";
import { useEffect, useState } from "react";
import { ImagePreviewDialog } from "@/components/ai-elements/image-preview-dialog.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { revealLocalMediaFile, saveMediaSourceFile } from "@/lib/mediaFileActions.js";
import { logger } from "@/logger.js";

const MAX_INLINE_MARKDOWN_MEDIA_BYTES = 8 * 1024 * 1024;

export function MarkdownMediaEmbed({
  path,
  format,
  alt,
  className,
  workspacePath,
  confineToWorkspace = true,
}: {
  path: string;
  format: MediaPreviewFormat;
  alt?: string;
  className?: string;
  workspacePath?: string;
  confineToWorkspace?: boolean;
}) {
  const services = useOptionalServices();
  const platform = useOptionalPlatform();
  const [dataUrl, setDataUrl] = useState<string | null>(null);
  const [mediaType, setMediaType] = useState(format.mediaType);
  const [failed, setFailed] = useState(false);
  const [viewerOpen, setViewerOpen] = useState(false);
  const fileName = path.split(/[\\/]/u).pop() ?? (format.kind === "video" ? "video.mp4" : "audio.wav");
  const label = alt?.trim() || fileName;

  useEffect(() => {
    setDataUrl(null);
    setFailed(false);
    setMediaType(format.mediaType);
    if (!services) return;
    if (confineToWorkspace && !workspacePath) {
      setFailed(true);
      return;
    }
    let disposed = false;
    services.fileService
      .readMediaPreview({
        path,
        maxBytes: MAX_INLINE_MARKDOWN_MEDIA_BYTES,
        ...(confineToWorkspace ? { withinRoot: workspacePath } : {}),
      })
      .then((preview) => {
        if (disposed) return;
        const resolvedMime = preview.mediaType || format.mediaType;
        setMediaType(resolvedMime);
        setDataUrl(`data:${resolvedMime};base64,${preview.dataBase64}`);
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setFailed(true);
        logger.warn("[MarkdownMediaEmbed] Local media preview failed", {
          path,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      disposed = true;
    };
  }, [confineToWorkspace, format.mediaType, path, services, workspacePath]);

  if (failed) {
    return (
      <div
        className={cn(
          "my-3 inline-flex max-w-full items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-ui-sm text-foreground-subtle",
          className,
        )}
        data-markdown-local-media="error"
        data-markdown-media-kind={format.kind}
        title={path}
      >
        {format.kind === "video" ? <FilmIcon className="size-4 shrink-0" /> : <Volume2Icon className="size-4 shrink-0" />}
        <span className="min-w-0 truncate">Media unavailable: {label}</span>
      </div>
    );
  }

  if (!dataUrl) {
    return (
      <div
        className={cn(
          "my-3 inline-flex max-w-full items-center gap-2 rounded-xl border border-border bg-card px-3 py-2 text-ui-sm text-foreground-subtle",
          className,
        )}
        data-markdown-local-media="loading"
        data-markdown-media-kind={format.kind}
        role="status"
      >
        {format.kind === "video" ? <FilmIcon className="size-4 shrink-0" /> : <Volume2Icon className="size-4 shrink-0" />}
        <span>Loading {label}…</span>
      </div>
    );
  }

  return (
    <div
      className={cn("my-3 flex max-w-[min(100%,30rem)] flex-col gap-1.5", className)}
      data-markdown-local-media="ready"
      data-markdown-media-kind={format.kind}
    >
      {format.kind === "video" ? (
        <div className="relative inline-block max-w-full">
          <video
            controls
            playsInline
            preload="metadata"
            src={dataUrl}
            className="max-h-[26rem] max-w-full rounded-xl border border-border bg-background"
            data-markdown-video=""
          />
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="Open video full screen"
            data-markdown-video-expand=""
            className="absolute top-2 right-2 rounded-full border border-border bg-background/90 text-foreground shadow-xs"
            onClick={() => setViewerOpen(true)}
          >
            <Maximize2Icon className="size-3.5" />
          </Button>
          <ImagePreviewDialog
            dialogTestId="markdown-video-lightbox"
            open={viewerOpen}
            onOpenChange={setViewerOpen}
            items={[{ alt: label, filename: fileName, src: dataUrl, mediaType }]}
            initialIndex={0}
          />
        </div>
      ) : (
        <div className="rounded-xl border border-border bg-card px-3 py-2">
          <p className="mb-1.5 truncate text-ui-xs text-foreground-subtle">{label}</p>
          <audio
            controls
            preload="metadata"
            src={dataUrl}
            className="w-full"
            data-markdown-audio=""
          />
        </div>
      )}
      <div className="flex flex-wrap items-center gap-1">
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label={`Save ${fileName}`}
          onClick={() => void saveMediaSourceFile({ src: dataUrl, suggestedName: fileName, mediaType }, platform)}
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
            onClick={() => void revealLocalMediaFile(path, platform)}
          >
            <FolderOpenIcon className="size-3.5" />
            Reveal
          </Button>
        ) : null}
      </div>
    </div>
  );
}
