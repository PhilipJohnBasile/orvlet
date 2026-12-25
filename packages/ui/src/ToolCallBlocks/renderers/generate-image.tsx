import { CopyIcon, DownloadIcon, FolderOpenIcon, ImageIcon } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
  ImagePreviewDialog,
  type ImagePreviewDialogItem,
} from "@/components/ai-elements/image-preview-dialog.js";
import { cn } from "@/components/lib/utils.js";
import { TRANSPARENCY_CHECKERBOARD_CLASS } from "@/components/transparencyCheckerboard.js";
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
  absoluteImagePath,
  describeImageControl,
  describeImageEdit,
  readGenerateImageInput,
  readGenerateImageView,
} from "./generateImageView.js";

export { isGenerateImageToolCall } from "./generateImageView.js";

// GenerateImage (specs/orvlet-engine-images.md): the prompt, the saved path, and a preview of the
// PNG read back from the workspace file (the transcript keeps only the path, not the image). An
// edit (specs/orvlet-engine-image-editing.md) also names its source and mask and shows the source
// next to the result as a unified Before/After lightbox gallery.

const GENERATE_IMAGE_ICON = <ImageIcon className="size-4 shrink-0 text-foreground-subtle" />;

function useWorkspaceImageDataUrl(path: string | undefined, workspacePath: string | undefined) {
  const services = useOptionalServices();
  const [source, setSource] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setSource(null);
    setFailed(false);
    if (!path || !services) return;
    let disposed = false;
    services.fileService
      .readMediaPreview({ path, ...(workspacePath ? { withinRoot: workspacePath } : {}) })
      .then((preview) => {
        if (!disposed) setSource(`data:${preview.mediaType};base64,${preview.dataBase64}`);
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setFailed(true);
        logger.warn("[GenerateImage] Reading an image preview failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      disposed = true;
    };
  }, [path, services, workspacePath]);

  return { source, failed };
}

function ImageQuickActions({
  source,
  path,
}: {
  source: string | null;
  path: string;
}) {
  const platform = useOptionalPlatform();
  const fileName = path.split("/").pop() ?? "image.png";
  if (!source && !platform?.localFileAction) return null;
  return (
    <div className="flex flex-wrap items-center gap-1" data-testid="generate-image-actions">
      {source ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label="Copy image"
          data-testid="generate-image-copy"
          onClick={() => void copyMediaImageToClipboard(source)}
        >
          <CopyIcon className="size-3.5" />
          Copy
        </Button>
      ) : null}
      {source ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label="Save image"
          data-testid="generate-image-save"
          onClick={() => void saveMediaSourceFile({ src: source, suggestedName: fileName, mediaType: "image/png" }, platform)}
        >
          <DownloadIcon className="size-3.5" />
          Save…
        </Button>
      ) : null}
      {platform?.localFileAction ? (
        <Button
          type="button"
          size="xs"
          variant="ghost"
          aria-label="Show in Finder"
          data-testid="generate-image-reveal"
          onClick={() => void revealLocalMediaFile(path, platform)}
        >
          <FolderOpenIcon className="size-3.5" />
          Reveal
        </Button>
      ) : null}
    </div>
  );
}

function ImagePreviewButton({
  source,
  failed,
  alt,
  openLabel,
  testId,
  transparent,
  onOpen,
}: {
  source: string | null;
  failed: boolean;
  alt: string;
  openLabel: string;
  testId: string;
  transparent?: boolean;
  onOpen: () => void;
}) {
  if (failed) return <p className="text-ui-sm text-foreground-subtle">The image file could not be read (moved or deleted?).</p>;
  if (!source) return <p className="text-ui-sm text-foreground-subtle">Loading the image…</p>;
  return (
    <button
      type="button"
      className={cn(
        "block max-w-full cursor-zoom-in overflow-hidden rounded-lg border border-border",
        transparent && TRANSPARENCY_CHECKERBOARD_CLASS,
      )}
      aria-label={openLabel}
      data-transparent-backdrop={transparent ? "true" : undefined}
      onClick={onOpen}
    >
      <img src={source} alt={alt} className="max-h-96 max-w-full object-contain" data-testid={testId} />
    </button>
  );
}

function GeneratedImageGallerySection({
  path,
  sourcePath,
  workspacePath,
  alt,
  transparent,
}: {
  path: string;
  sourcePath?: string;
  workspacePath?: string;
  alt: string;
  transparent: boolean;
}) {
  const resultImage = useWorkspaceImageDataUrl(path, workspacePath);
  const sourceImage = useWorkspaceImageDataUrl(sourcePath, workspacePath);
  const [lightbox, setLightbox] = useState<{ open: boolean; index: number }>({ open: false, index: 0 });

  const galleryItems = useMemo<ImagePreviewDialogItem[]>(() => {
    const items: ImagePreviewDialogItem[] = [];
    if (sourcePath && sourceImage.source) {
      items.push({
        alt: "Source image (Before)",
        filename: sourcePath.split("/").pop() ?? "before.png",
        src: sourceImage.source,
      });
    }
    if (resultImage.source) {
      items.push({
        alt,
        filename: path.split("/").pop() ?? "image.png",
        src: resultImage.source,
      });
    }
    return items;
  }, [alt, path, resultImage.source, sourceImage.source, sourcePath]);

  const resultIndex = sourcePath && sourceImage.source ? 1 : 0;

  return (
    <div className="space-y-2">
      {sourcePath ? (
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2" data-testid="generate-image-before-after">
          <figure className="min-w-0 space-y-1">
            <figcaption className="text-ui-xs text-foreground-subtle">Before</figcaption>
            <ImagePreviewButton
              source={sourceImage.source}
              failed={sourceImage.failed}
              alt="Source image"
              openLabel="Open the source image"
              testId="generate-image-source-preview"
              onOpen={() => setLightbox({ open: true, index: 0 })}
            />
          </figure>
          <figure className="min-w-0 space-y-1">
            <figcaption className="text-ui-xs text-foreground-subtle">After</figcaption>
            <ImagePreviewButton
              source={resultImage.source}
              failed={resultImage.failed}
              alt={alt}
              openLabel="Open the edited image"
              testId="generate-image-preview"
              transparent={transparent}
              onOpen={() => setLightbox({ open: true, index: resultIndex })}
            />
          </figure>
        </div>
      ) : (
        <ImagePreviewButton
          source={resultImage.source}
          failed={resultImage.failed}
          alt={alt}
          openLabel="Open the generated image"
          testId="generate-image-preview"
          transparent={transparent}
          onOpen={() => setLightbox({ open: true, index: 0 })}
        />
      )}
      <ImageQuickActions source={resultImage.source} path={path} />
      <ImagePreviewDialog
        dialogTestId="generate-image-lightbox"
        open={lightbox.open}
        onOpenChange={(open) => setLightbox((current) => ({ ...current, open }))}
        items={galleryItems}
        initialIndex={lightbox.index}
      />
    </div>
  );
}

export function GenerateImageToolCallBlock(context: ToolCallBlockRenderContext) {
  const { toolCallNode, isRunning, statusLabel, errorText } = context;
  const { toolCall } = toolCallNode;
  const input = readGenerateImageInput(toolCall);
  const view = readGenerateImageView(toolCall, context.workspacePath);
  const failure =
    toolCall.status === "failed"
      ? errorText
      : view && view.status !== "success"
        ? (view.error ?? "The image was not generated.")
        : undefined;
  const path = view?.status === "success" ? view.absolutePath : undefined;
  const editDescription = describeImageEdit(input);
  const controlDescription = describeImageControl(input);
  const sourcePath = path && input.sourcePath ? absoluteImagePath(input.sourcePath, context.workspacePath) : undefined;
  const transparent = input.background === "transparent" || view?.transparent === true;
  const facts =
    view?.status === "success"
      ? [
          view.width && view.height ? `${view.width}×${view.height}` : undefined,
          transparent ? "transparent background" : undefined,
          view.model,
          view.seed !== undefined ? `seed ${view.seed}` : undefined,
          view.steps !== undefined ? `${view.steps} steps` : undefined,
          view.seconds !== undefined ? `${view.seconds.toFixed(1)} s` : undefined,
        ]
          .filter(Boolean)
          .join(" · ")
      : "";

  const primaryText = useMemo(
    () => <span className="min-w-0 truncate">{view?.filePath ?? input.path ?? "Image"}</span>,
    [input.path, view?.filePath],
  );
  const secondaryText = useMemo(
    () => (facts ? <span className="min-w-0 truncate text-foreground-subtle">{facts}</span> : undefined),
    [facts],
  );
  const editing = Boolean(input.sourcePath || input.sourceArtifact);
  const alt = input.prompt ?? (editing ? "Edited image" : "Generated image");
  const renderContent = useCallback(
    () => (
      <div className="space-y-2 rounded-xl border border-border bg-panel px-4 py-3" data-testid="generate-image-card">
        {input.prompt ? <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground-subtle">{input.prompt}</p> : null}
        {editDescription ? (
          <p className="break-words text-ui-xs text-foreground-subtle" data-testid="generate-image-edit">
            {editDescription}
          </p>
        ) : null}
        {controlDescription ? (
          <p className="break-words text-ui-xs text-foreground-subtle" data-testid="generate-image-control">
            {controlDescription}
          </p>
        ) : null}
        {failure ? <p className="text-ui-base text-foreground-subtle">{failure}</p> : null}
        {path ? (
          <GeneratedImageGallerySection
            path={path}
            {...(sourcePath ? { sourcePath } : {})}
            {...(context.workspacePath ? { workspacePath: context.workspacePath } : {})}
            alt={alt}
            transparent={transparent}
          />
        ) : null}
        {facts ? <p className="text-ui-xs text-foreground-subtle">{facts}</p> : null}
      </div>
    ),
    [alt, context.workspacePath, controlDescription, editDescription, facts, failure, input.prompt, path, sourcePath, transparent],
  );
  const doneLabel = editing ? (view?.status === "success" ? "Edited image" : "Image edit") : "Generated image";

  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={GENERATE_IMAGE_ICON}
      showIcon={context.showIcon !== false}
      canToggle={context.canToggle ?? true}
      forceOpen={context.forceOpen ?? Boolean(path)}
      kindLabel={isRunning ? (editing ? "Editing image" : "Generating image") : doneLabel}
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
