// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// GenerateMedia transcript card (specs/media-creation-jobs.md): renders workspace-confined inline
// previews for generated image galleries, speech/music audio players, and short video clips with
// Copy/Save/Reveal and fullscreen ImagePreviewDialog support.
import {
  AudioLinesIcon,
  CopyIcon,
  DownloadIcon,
  FilmIcon,
  FolderOpenIcon,
  ImageIcon,
  Maximize2Icon,
  MusicIcon,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ImagePreviewDialog,
  type ImagePreviewDialogItem,
} from "@/components/ai-elements/image-preview-dialog.js";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import {
  copyMediaImageToClipboard,
  revealLocalMediaFile,
  saveMediaSourceFile,
} from "@/lib/mediaFileActions.js";
import { logger } from "@/logger.js";
import { ToolLayout } from "@/ToolCallBlocks/ToolLayout.js";
import type { ToolCallBlockRenderContext } from "@/ToolCallBlocks/shared.js";
import {
  readGenerateMediaInput,
  readGenerateMediaView,
  type GenerateMediaArtifactView,
  type GenerateMediaModality,
} from "./generateMediaView.js";

export { isGenerateMediaToolCall } from "./generateMediaView.js";

const MAX_INLINE_MEDIA_PREVIEW_BYTES = 8 * 1024 * 1024;

function modalityIcon(modality: GenerateMediaModality | undefined) {
  switch (modality) {
    case "audio":
      return <AudioLinesIcon className="size-4 shrink-0 text-foreground-subtle" />;
    case "music":
      return <MusicIcon className="size-4 shrink-0 text-foreground-subtle" />;
    case "video":
      return <FilmIcon className="size-4 shrink-0 text-foreground-subtle" />;
    default:
      return <ImageIcon className="size-4 shrink-0 text-foreground-subtle" />;
  }
}

function modalityKindLabel(modality: GenerateMediaModality | undefined, isRunning: boolean): string {
  if (isRunning) {
    switch (modality) {
      case "audio":
        return "Generating audio";
      case "music":
        return "Generating music";
      case "video":
        return "Generating video";
      default:
        return "Generating media";
    }
  }
  switch (modality) {
    case "audio":
      return "Generated audio";
    case "music":
      return "Generated music";
    case "video":
      return "Generated video";
    case "image":
      return "Generated images";
    default:
      return "Generated media";
  }
}

function useWorkspaceMediaSource(
  artifact: GenerateMediaArtifactView,
  workspacePath: string | undefined,
): { src: string | null; mediaType: string; failed: boolean } {
  const services = useOptionalServices();
  const [src, setSrc] = useState<string | null>(null);
  const [mediaType, setMediaType] = useState(artifact.mime);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setSrc(null);
    setFailed(false);
    setMediaType(artifact.mime);
    if (!artifact.absolutePath || !services) return;
    let disposed = false;
    services.fileService
      .readMediaPreview({
        path: artifact.absolutePath,
        maxBytes: MAX_INLINE_MEDIA_PREVIEW_BYTES,
        ...(workspacePath ? { withinRoot: workspacePath } : {}),
      })
      .then((preview) => {
        if (disposed) return;
        const resolvedMime = preview.mediaType || artifact.mime;
        setMediaType(resolvedMime);
        setSrc(`data:${resolvedMime};base64,${preview.dataBase64}`);
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setFailed(true);
        logger.warn("[GenerateMedia] Reading media artifact preview failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      disposed = true;
    };
  }, [artifact.absolutePath, artifact.mime, services, workspacePath]);

  return { src, mediaType, failed };
}

function MediaArtifactCard({
  artifact,
  workspacePath,
  prompt,
  onOpenLightbox,
}: {
  artifact: GenerateMediaArtifactView;
  workspacePath?: string;
  prompt?: string;
  onOpenLightbox: (item: ImagePreviewDialogItem) => void;
}) {
  const platform = useOptionalPlatform();
  const { src, mediaType, failed } = useWorkspaceMediaSource(artifact, workspacePath);
  const fileName = artifact.path.split("/").pop() ?? "media";

  return (
    <div className="space-y-1.5" data-testid={`generate-media-artifact-${artifact.kind}`}>
      {failed ? (
        <p className="text-ui-sm text-foreground-subtle">
          Preview unavailable for {artifact.path} (moved, deleted, or larger than 8 MB).
        </p>
      ) : !src ? (
        <p className="text-ui-sm text-foreground-subtle">Loading {fileName}…</p>
      ) : artifact.kind === "image" ? (
        <button
          type="button"
          className="block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-border"
          aria-label={`Open ${fileName}`}
          onClick={() => onOpenLightbox({ alt: prompt || fileName, filename: fileName, src, mediaType })}
        >
          <img
            src={src}
            alt={prompt || fileName}
            className="max-h-96 max-w-full object-contain"
            data-testid="generate-media-image"
          />
        </button>
      ) : artifact.kind === "audio" ? (
        <audio
          controls
          preload="metadata"
          src={src}
          className="w-full max-w-lg"
          data-testid="generate-media-audio"
        />
      ) : artifact.kind === "video" ? (
        <div className="relative inline-block max-w-full">
          <video
            controls
            playsInline
            preload="metadata"
            src={src}
            className="max-h-96 max-w-full rounded-lg border border-border bg-background"
            data-testid="generate-media-video"
          />
          <Button
            type="button"
            size="icon-sm"
            variant="ghost"
            aria-label="Open full screen"
            data-testid="generate-media-video-expand"
            className="absolute top-2 right-2 rounded-full border border-border bg-background/90 text-foreground shadow-xs"
            onClick={() => onOpenLightbox({ alt: prompt || fileName, filename: fileName, src, mediaType })}
          >
            <Maximize2Icon className="size-3.5" />
          </Button>
        </div>
      ) : (
        <p className="font-mono text-ui-xs text-foreground-subtle">{artifact.path}</p>
      )}
      <div className="flex flex-wrap items-center gap-1">
        {src && artifact.kind === "image" ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label="Copy image"
            data-testid="generate-media-copy"
            onClick={() => void copyMediaImageToClipboard(src)}
          >
            <CopyIcon className="size-3.5" />
            Copy
          </Button>
        ) : null}
        {src ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={`Save ${fileName}`}
            data-testid="generate-media-save"
            onClick={() => void saveMediaSourceFile({ src, suggestedName: fileName, mediaType }, platform)}
          >
            <DownloadIcon className="size-3.5" />
            Save…
          </Button>
        ) : null}
        {artifact.absolutePath && platform?.localFileAction ? (
          <Button
            type="button"
            size="xs"
            variant="ghost"
            aria-label={`Reveal ${fileName}`}
            data-testid="generate-media-reveal"
            onClick={() => void revealLocalMediaFile(artifact.absolutePath!, platform)}
          >
            <FolderOpenIcon className="size-3.5" />
            Reveal
          </Button>
        ) : null}
        <span className="truncate font-mono text-ui-xs text-foreground-subtlest">{artifact.path}</span>
      </div>
    </div>
  );
}

export function GenerateMediaToolCallBlock(context: ToolCallBlockRenderContext) {
  const { toolCallNode, isRunning, statusLabel, errorText } = context;
  const { toolCall } = toolCallNode;
  const input = readGenerateMediaInput(toolCall);
  const view = readGenerateMediaView(toolCall, context.workspacePath);
  const [lightboxItem, setLightboxItem] = useState<ImagePreviewDialogItem | null>(null);

  const failure =
    toolCall.status === "failed"
      ? errorText
      : view && view.status !== "success"
        ? (view.error ?? "Media generation failed.")
        : undefined;
  const artifacts = view?.status === "success" ? view.artifacts : [];
  const inferredModality: GenerateMediaModality | undefined =
    input.modality ??
    (artifacts[0]?.kind === "audio"
      ? "audio"
      : artifacts[0]?.kind === "video"
        ? "video"
        : artifacts[0]?.kind === "image"
          ? "image"
          : undefined);
  const facts = [
    view?.model,
    view?.routeId ?? input.routeId,
    input.size,
    input.durationSeconds !== undefined ? `${input.durationSeconds} s` : undefined,
    artifacts.length > 1 ? `${artifacts.length} files` : undefined,
  ]
    .filter(Boolean)
    .join(" · ");

  const primaryLabel =
    artifacts.length === 1
      ? artifacts[0]!.path
      : artifacts.length > 1
        ? `${artifacts.length} media files`
        : (input.prompt?.slice(0, 60) ?? "Media");

  const primaryText = useMemo(() => <span className="min-w-0 truncate">{primaryLabel}</span>, [primaryLabel]);
  const secondaryText = useMemo(
    () => (facts ? <span className="min-w-0 truncate text-foreground-subtle">{facts}</span> : undefined),
    [facts],
  );

  const renderContent = useCallback(
    () => (
      <div className="space-y-3 rounded-xl border border-border bg-panel px-4 py-3" data-testid="generate-media-card">
        {input.prompt ? (
          <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground-subtle">{input.prompt}</p>
        ) : null}
        {failure ? <p className="text-ui-base text-foreground-subtle">{failure}</p> : null}
        {artifacts.length > 0 ? (
          <div className={artifacts.length > 1 && inferredModality === "image" ? "grid grid-cols-1 gap-3 sm:grid-cols-2" : "space-y-3"}>
            {artifacts.map((artifact) => (
              <MediaArtifactCard
                key={artifact.path}
                artifact={artifact}
                {...(context.workspacePath ? { workspacePath: context.workspacePath } : {})}
                {...(input.prompt ? { prompt: input.prompt } : {})}
                onOpenLightbox={setLightboxItem}
              />
            ))}
          </div>
        ) : null}
        {facts ? <p className="text-ui-xs text-foreground-subtle">{facts}</p> : null}
        <ImagePreviewDialog
          dialogTestId="generate-media-lightbox"
          open={lightboxItem !== null}
          onOpenChange={(open) => {
            if (!open) setLightboxItem(null);
          }}
          items={lightboxItem ? [lightboxItem] : []}
          initialIndex={0}
        />
      </div>
    ),
    [artifacts, context.workspacePath, facts, failure, inferredModality, input.prompt, lightboxItem],
  );

  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={modalityIcon(inferredModality)}
      showIcon={context.showIcon !== false}
      canToggle={context.canToggle ?? true}
      forceOpen={context.forceOpen ?? artifacts.length > 0}
      kindLabel={modalityKindLabel(inferredModality, isRunning)}
      sourceLabel={context.sourceLabel}
      primaryText={primaryText}
      secondaryText={secondaryText}
      statusLabel={statusLabel}
      statusTooltip={toolCall.status === "failed" ? errorText : undefined}
      showFailureStatus={toolCall.status === "failed" || (view !== null && view.status !== "success")}
      isRunning={isRunning}
      title={toolCall.title}
      renderContent={renderContent}
    />
  );
}
