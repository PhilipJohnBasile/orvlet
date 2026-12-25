"use client";

import type { FileMediaPreview } from "@orvlet/shared";
import { decodeMarkdownArtifactImageSource, getMediaPreviewFormat } from "@orvlet/shared";
import { CopyIcon, DownloadIcon, FolderOpenIcon, ImageIcon, ImageOffIcon } from "lucide-react";
import { Children, isValidElement } from "react";
import type { ComponentProps, CSSProperties, MouseEvent } from "react";
import { useEffect, useMemo, useRef, useState } from "react";
import { ImagePreviewDialog } from "@/components/ai-elements/image-preview-dialog.js";
import {
  sanitizeImageSourceForLog,
  type ImagePreviewDialogItem,
} from "@/components/ai-elements/image-preview-dialog.js";
import {
  ImageThumbnailGallery,
  imageThumbnailClassName,
  imageThumbnailTriggerClassName,
} from "@/components/ai-elements/image-thumbnail-gallery.js";
import { MarkdownMediaEmbed } from "@/components/ai-elements/markdown-media-embed.js";
import {
  approveRemoteMarkdownImage,
  approveRemoteMarkdownImageHost,
  classifyRemoteMarkdownImageSource,
  type RemoteMarkdownImageSource,
  useRemoteMarkdownImageApproval,
} from "@/components/ai-elements/remote-markdown-image-approvals.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useRestrictedProfile } from "@/hooks/useRestrictedProfile.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { isImagePreviewPath } from "@/lib/codeViewer.js";
import { resolveMarkdownFileLink } from "@/lib/markdownFileLink.js";
import {
  copyMediaImageToClipboard,
  revealLocalMediaFile,
  saveMediaSourceFile,
} from "@/lib/mediaFileActions.js";
import { logger } from "@/logger.js";

export { clampImagePreviewOffset as clampMarkdownImagePreviewOffset } from "@/components/ai-elements/image-preview-dialog.js";

/** Why Main refused a remote media URL, in words the user can act on. */
function describeMediaRefusal(reason: string): string {
  switch (reason) {
    case "blockedAddress":
      return "it points at a private or local address";
    case "tooManyRedirects":
      return "it redirects too many times";
    case "unresolved":
      return "the host could not be found";
    case "notMedia":
      return "it is not an image, audio or video file";
    case "tooLarge":
      return "it is larger than 10 MB";
    case "invalid":
      return "the address is not valid";
    default:
      return "the request failed";
  }
}

export type MarkdownImageProps = ComponentProps<"img"> & {
  node?: unknown;
  workspacePath?: string;
  workspaceHomePath?: string;
  /**
   * Local images must really be inside `workspacePath` (symlinks followed; absolute, `~` and `..`
   * paths outside it show the unavailable placeholder). On by default for answers; only a Markdown
   * file the user opened in the preview pane turns it off.
   */
  confineToWorkspace?: boolean;
  /**
   * Directory of the Markdown file the user opened; relative image links resolve from it
   * (including `../`). Preview pane only: conversation Markdown omits it and keeps
   * workspace-root resolution.
   */
  sourceDirectoryPath?: string;
  /**
   * Load remote http(s) images without a click. On only for a Markdown file the user opened in
   * the preview pane; the restricted profile (checked below) and Main's Work-offline filter
   * still block them. Conversation Markdown leaves it off (click-to-load).
   */
  loadRemoteImagesByDefault?: boolean;
  sessionId?: string;
  /** Extra classes for the enlarge button around the image (answer boards fill their card). */
  triggerClassName?: string;
  readAttachment?: (params: {
    sessionId: string;
    ref: string;
  }) => Promise<{ bytes: Uint8Array; mediaType: string } | { url: string; mediaType: string }>;
};

const markdownImageOnlyLinePattern = /^\s*!\[[^\]]*]\([^\n]+\)\s*$/;
const markdownFenceLinePattern = /^( {0,3})(`{3,}|~{3,})(.*)$/;

/**
 * Streamdown will be rehype Blocks are broken by an empty line. Only empty lines between straight lines are removed, allowing the same group of images to enter
 * The same Markdown Blocks; similar text in the code bar must remain original.
 */
export function normalizeConsecutiveMarkdownImageBlocks(markdown: string): string {
  const lines = markdown.split("\n");
  const normalized: string[] = [];
  let activeFenceMarker: "`" | "~" | null = null;
  let activeFenceLength = 0;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? "";
    const fenceMatch = line.match(markdownFenceLinePattern);
    const fenceRun = fenceMatch?.[2];
    if (fenceRun) {
      const marker = fenceRun[0] as "`" | "~";
      const suffix = fenceMatch[3] ?? "";
      if (
        activeFenceMarker === marker &&
        fenceRun.length >= activeFenceLength &&
        suffix.trim() === ""
      ) {
        activeFenceMarker = null;
        activeFenceLength = 0;
      } else if (!activeFenceMarker && (marker === "~" || !suffix.includes("`"))) {
        activeFenceMarker = marker;
        activeFenceLength = fenceRun.length;
      }
      normalized.push(line);
      continue;
    }

    if (!activeFenceMarker && markdownImageOnlyLinePattern.test(line)) {
      normalized.push(line);
      let nextIndex = index + 1;
      while (nextIndex < lines.length && !(lines[nextIndex] ?? "").trim()) {
        nextIndex += 1;
      }
      if (
        nextIndex > index + 1 &&
        nextIndex < lines.length &&
        markdownImageOnlyLinePattern.test(lines[nextIndex] ?? "")
      ) {
        index = nextIndex - 1;
      }
      continue;
    }

    normalized.push(line);
  }

  return normalized.join("\n");
}

/**
 * Streamdown's hardening filters custom rehype properties, so in React component mapping
 * the layer recognizes pure image paragraphs, ensuring gallery labels and responsive classes are not stripped by sanitization.
 */
export function MarkdownImageParagraph({
  children,
  node: _node,
  ...props
}: ComponentProps<"p"> & { node?: unknown }) {
  const meaningfulChildren = Children.toArray(children).filter(
    (child) => typeof child !== "string" || child.trim().length > 0,
  );
  const isImageGallery =
    meaningfulChildren.length >= 2 &&
    meaningfulChildren.every(
      (child) =>
        isValidElement(child) &&
        (child.props as { node?: { tagName?: string } }).node?.tagName === "img",
    );

  if (isImageGallery) {
    return (
      <ImageThumbnailGallery data-markdown-image-gallery="">
        {meaningfulChildren}
      </ImageThumbnailGallery>
    );
  }

  return <p {...props}>{children}</p>;
}

function formatMediaPreviewDataUrl(preview: FileMediaPreview): string {
  return `data:${preview.mediaType};base64,${preview.dataBase64}`;
}

function parsePositiveDimension(value: string | number | undefined): number | null {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?(?:px)?$/iu.test(trimmed)) return null;
  const parsed = Number.parseFloat(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/** Preserves authored image width/height aspect ratio within responsive chat bounds. */
export function authoredMarkdownImageStyle(
  width: string | number | undefined,
  height: string | number | undefined,
): CSSProperties | undefined {
  const w = parsePositiveDimension(width);
  const h = parsePositiveDimension(height);
  if (w !== null && h !== null) {
    return { width: `min(100%, ${Math.round(w)}px)`, aspectRatio: `${w} / ${h}` };
  }
  if (w !== null) {
    return { width: `min(100%, ${Math.round(w)}px)` };
  }
  if (h !== null) {
    return { maxHeight: `${Math.min(480, Math.round(h))}px` };
  }
  return undefined;
}

function readPreviewGroup(target: HTMLButtonElement): ImagePreviewDialogItem[] {
  const scope =
    target.closest("[data-markdown-image-gallery]") ??
    target.closest('[data-v4-assistant-message], [data-streamdown="message"], .prose');
  const buttons = scope
    ? Array.from(scope.querySelectorAll<HTMLButtonElement>("[data-markdown-image-trigger]"))
    : [target];
  return buttons.flatMap((button) => {
    const image = button.querySelector<HTMLImageElement>("img[data-markdown-image]");
    return image?.src ? [{ alt: image.alt, filename: image.alt, src: image.src }] : [];
  });
}

export function MarkdownImage({
  alt,
  className,
  node: _node,
  onError,
  onLoad,
  readAttachment,
  sessionId,
  src,
  triggerClassName,
  workspacePath,
  workspaceHomePath,
  confineToWorkspace = true,
  sourceDirectoryPath,
  loadRemoteImagesByDefault = false,
  ...props
}: MarkdownImageProps) {
  const { intl } = useOrvletIntl();
  const services = useOptionalServices();
  const resolvedSrc = typeof src === "string" ? src : "";
  const artifactRef = useMemo(() => decodeMarkdownArtifactImageSource(resolvedSrc), [resolvedSrc]);
  const localFileLink = useMemo(() => {
    // An attachment or artifact image is read through readAttachment, never as a workspace file.
    if (artifactRef) return null;
    let fileLink = resolveMarkdownFileLink(workspacePath, resolvedSrc, {
      homePath: workspaceHomePath,
      ...(sourceDirectoryPath ? { baseDirectoryPath: sourceDirectoryPath } : {}),
    });
    if (!fileLink && confineToWorkspace && workspacePath && resolvedSrc.split(/[\\/]/).includes("..")) {
      // A confined `..` relative src is still a local-file claim: resolve it against the
      // workspace so readMediaPreview's withinRoot check refuses the escape, instead of
      // rendering the raw relative src as a browser image.
      fileLink = resolveMarkdownFileLink(workspacePath, resolvedSrc, {
        homePath: workspaceHomePath,
        baseDirectoryPath: workspacePath,
      });
    }
    return fileLink;
  }, [artifactRef, confineToWorkspace, resolvedSrc, sourceDirectoryPath, workspaceHomePath, workspacePath]);
  const localImageLink = useMemo(
    () => (localFileLink && isImagePreviewPath(localFileLink.path) ? localFileLink : null),
    [localFileLink],
  );
  const localMediaEmbed = useMemo(() => {
    if (!localFileLink || localImageLink) return null;
    const format = getMediaPreviewFormat(localFileLink.path);
    return format ? { path: localFileLink.path, format } : null;
  }, [localFileLink, localImageLink]);
  const remoteSource = useMemo(
    () =>
      artifactRef || localImageLink || localMediaEmbed
        ? null
        : classifyRemoteMarkdownImageSource(resolvedSrc),
    [artifactRef, localImageLink, localMediaEmbed, resolvedSrc],
  );
  const remoteApproved = useRemoteMarkdownImageApproval(sessionId, remoteSource);
  // Restricted profile (specs/restricted-profile.md): a host without an embed exception is shown as
  // blocked with no load action. Main refuses the request too, whatever this label says.
  const { embedDecision, view: restrictedView, unavailable: restrictedUnavailable } = useRestrictedProfile();
  const restrictedEmbed = remoteSource ? embedDecision(remoteSource.url) : ({ allowed: true } as const);
  // Loading by default waits until the profile is known (or the Host has none), so a restricted
  // window never renders the image before its label catches up; Main cancels it either way.
  const mayLoadRemoteByDefault =
    loadRemoteImagesByDefault && (restrictedUnavailable || restrictedView !== null);
  // An approved remote image is fetched by Main through the media URL guard (specs/media-url-fetch-guard.md, row 2414): every
  // redirect hop is validated and private, carrier-grade NAT and zero-network addresses are refused. The image then shows as a data URL.
  const platform = useOptionalPlatform();
  const guardedFetch = platform?.fetchMediaUrl;
  const remoteAllowedNow = Boolean(remoteSource && restrictedEmbed.allowed && (remoteApproved || mayLoadRemoteByDefault));
  const [guardedRemote, setGuardedRemote] = useState<{ url: string; dataUrl?: string; refusal?: string } | null>(null);
  useEffect(() => {
    if (!remoteSource || !remoteAllowedNow || !guardedFetch) return;
    let disposed = false;
    void guardedFetch(remoteSource.url)
      .then((result) => {
        if (disposed) return;
        setGuardedRemote(result.ok ? { url: remoteSource.url, dataUrl: result.dataUrl } : { url: remoteSource.url, refusal: result.reason });
      })
      .catch(() => {
        if (!disposed) setGuardedRemote({ url: remoteSource.url, refusal: "failed" });
      });
    return () => {
      disposed = true;
    };
  }, [guardedFetch, remoteAllowedNow, remoteSource]);
  const guardedState = remoteSource && guardedRemote?.url === remoteSource.url ? guardedRemote : null;
  const [localImageDataUrl, setLocalImageDataUrl] = useState<string | null>(null);
  const [localImageFailed, setLocalImageFailed] = useState(false);
  const [artifactImageUrl, setArtifactImageUrl] = useState<string | null>(null);
  const [artifactImageFailed, setArtifactImageFailed] = useState(false);
  const [previewItems, setPreviewItems] = useState<ImagePreviewDialogItem[]>([]);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [browserImageState, setBrowserImageState] = useState<{
    source: string;
    status: "loading" | "loaded" | "error";
  }>({ source: "", status: "loading" });
  const previewTriggerRef = useRef<HTMLButtonElement | null>(null);
  const focusTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setLocalImageDataUrl(null);
    setLocalImageFailed(false);
    if (!localImageLink || !services) return;
    if (confineToWorkspace && !workspacePath) {
      setLocalImageFailed(true);
      return;
    }

    let disposed = false;
    services.fileService
      .readMediaPreview({ path: localImageLink.path, ...(confineToWorkspace ? { withinRoot: workspacePath } : {}) })
      .then((preview) => {
        if (!disposed) setLocalImageDataUrl(formatMediaPreviewDataUrl(preview));
      })
      .catch((error) => {
        if (disposed) return;
        setLocalImageFailed(true);
        logger.warn("[MarkdownImage] markdown Local image forecast failed", {
          path: localImageLink.path,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      disposed = true;
    };
  }, [confineToWorkspace, localImageLink, services, workspacePath]);

  useEffect(
    () => () => {
      // After closing the preview, the distinctive focus recovery may be later than the message nod discharge,
      // You must delete the old task to avoid focusing on the image button that has been removed from the document.
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
      }
    },
    [],
  );

  useEffect(() => {
    setArtifactImageUrl(null);
    setArtifactImageFailed(false);
    if (!artifactRef) return;
    if (!sessionId || !readAttachment) {
      setArtifactImageFailed(true);
      return;
    }

    let disposed = false;
    let objectUrl: string | null = null;
    readAttachment({ sessionId, ref: artifactRef })
      .then((result) => {
        if (disposed) return;
        if ("url" in result) {
          setArtifactImageUrl(result.url);
          return;
        }
        objectUrl = URL.createObjectURL(
          new Blob([Uint8Array.from(result.bytes)], { type: result.mediaType }),
        );
        setArtifactImageUrl(objectUrl);
      })
      .catch((error) => {
        if (disposed) return;
        setArtifactImageFailed(true);
        logger.warn("[MarkdownImage] assistant artifact Photo Preview Failure", {
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      disposed = true;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [artifactRef, readAttachment, sessionId]);

  const displaySrc = artifactRef
    ? artifactImageUrl
    : localImageLink
      ? localImageDataUrl
      : remoteSource && guardedFetch
        ? (guardedState?.dataUrl ?? null)
        : resolvedSrc;
  if (!resolvedSrc) return null;
  if (localMediaEmbed) {
    return (
      <MarkdownMediaEmbed
        path={localMediaEmbed.path}
        format={localMediaEmbed.format}
        {...(alt ? { alt } : {})}
        {...(className ? { className } : {})}
        {...(workspacePath ? { workspacePath } : {})}
        confineToWorkspace={confineToWorkspace}
      />
    );
  }
  if (remoteSource && remoteAllowedNow && guardedFetch && guardedState?.refusal) {
    return (
      <span
        className={cn(
          "inline-flex max-w-full items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 align-middle text-ui-base text-foreground-subtle",
          className,
        )}
        data-markdown-remote-image="refused"
        data-refusal={guardedState.refusal}
        title={remoteSource.url}
      >
        <ImageOffIcon aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0 truncate">{`Remote image from ${remoteSource.host} was not loaded: ${describeMediaRefusal(guardedState.refusal)}`}</span>
      </span>
    );
  }
  if ((artifactRef || localImageLink) && !displaySrc) {
    const failed = artifactRef ? artifactImageFailed : localImageFailed;
    return (
      <div
        aria-label={failed ? intl.formatMessage({ id: "codeViewer.imageUnavailable" }) : undefined}
        className={cn(
          "flex min-h-32 w-full items-center justify-center rounded-xl border border-border bg-card px-3 py-2 text-center text-ui-base text-foreground-subtle md:h-44 md:w-56 md:shrink-0",
          className,
        )}
        data-markdown-local-image={failed ? "error" : "loading"}
        role={failed ? "img" : "status"}
        title={localImageLink?.path}
      >
        {failed ? (
          <span className="flex min-w-0 flex-col items-center gap-1">
            <ImageOffIcon aria-hidden="true" className="size-6" />
            {alt ? <span className="min-w-0 max-w-full truncate">{alt}</span> : null}
          </span>
        ) : (
          intl.formatMessage({ id: "common.loading" })
        )}
      </div>
    );
  }
  if (remoteSource && !restrictedEmbed.allowed) {
    return (
      <span
        className={cn(
          "inline-flex max-w-full items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 align-middle text-ui-base text-foreground-subtle",
          className,
        )}
        data-markdown-remote-image="restricted"
        title={remoteSource.url}
      >
        <ImageOffIcon aria-hidden="true" className="size-4 shrink-0" />
        <span className="min-w-0 truncate">{`Remote image from ${remoteSource.host} is blocked by the restricted profile`}</span>
      </span>
    );
  }
  if (remoteSource && !remoteApproved && !mayLoadRemoteByDefault) {
    return (
      <RemoteMarkdownImagePlaceholder
        className={className}
        conversationId={sessionId}
        source={remoteSource}
      />
    );
  }
  const effectiveImageStatus =
    browserImageState.source === displaySrc ? browserImageState.status : "loading";
  if (effectiveImageStatus === "error") {
    return (
      <div
        aria-label={intl.formatMessage({ id: "codeViewer.imageUnavailable" })}
        className={cn(
          "flex min-h-32 w-full items-center justify-center rounded-xl border border-border bg-card px-3 py-2 text-center text-ui-base text-foreground-subtle md:h-44 md:w-56 md:shrink-0",
          className,
        )}
        data-markdown-image-state="error"
        role="img"
        title={localImageLink?.path}
      >
        <span className="flex min-w-0 flex-col items-center gap-1">
          <ImageOffIcon aria-hidden="true" className="size-6" />
          {alt ? <span className="min-w-0 max-w-full truncate">{alt}</span> : null}
        </span>
      </div>
    );
  }

  const openPreview = (event: MouseEvent<HTMLButtonElement>) => {
    const items = readPreviewGroup(event.currentTarget);
    setPreviewItems(items);
    setPreviewIndex(
      Math.max(
        0,
        items.findIndex((item) => item.src === displaySrc),
      ),
    );
    setPreviewOpen(true);
  };
  const imageAlt = alt || intl.formatMessage({ id: "chat.attachments.preview.title" });
  const handlePreviewOpenChange = (open: boolean) => {
    setPreviewOpen(open);
    if (!open) {
      // Dialog After closing, manually return the focus to the image to trigger the button to avoid the focus falling body,
      // To allow keyboard users to continue browsing messages from the original picture.
      if (focusTimerRef.current !== null) {
        window.clearTimeout(focusTimerRef.current);
      }
      focusTimerRef.current = window.setTimeout(() => {
        previewTriggerRef.current?.focus();
        focusTimerRef.current = null;
      }, 0);
    }
  };

  const authoredStyle = authoredMarkdownImageStyle(props.width, props.height);
  const mergedImgStyle = authoredStyle || props.style ? { ...authoredStyle, ...props.style } : undefined;
  const saveSuggestedName = localImageLink?.path.split(/[\\/]/u).pop() ?? (imageAlt || "image.png");
  const canShowQuickActions = Boolean(displaySrc && effectiveImageStatus === "loaded");

  return (
    <>
      <span
        className="group/markdown-image relative my-4 block w-fit max-w-[min(100%,30rem)]"
        data-markdown-image-container=""
      >
        <button
          ref={previewTriggerRef}
          type="button"
          aria-label={intl.formatMessage({ id: "chat.attachments.preview.open" })}
          className={cn(
            imageThumbnailTriggerClassName,
            "my-0",
            effectiveImageStatus === "loading" &&
              // The Gallery of Father’s Reaction w-auto/h-44 Selector priority is higher than the normal size class,
              // The loading mode is completely localized inside, leading to the breadth of the button collapsing; the fixed square is required only during the loading.
              "relative !h-44 !w-44 !max-w-full cursor-default",
            triggerClassName,
          )}
          data-image-thumbnail-trigger=""
          data-markdown-image-trigger=""
          onClick={openPreview}
          title={localImageLink?.path}
        >
          {effectiveImageStatus === "loading" ? (
            <span
              aria-label={intl.formatMessage({ id: "common.loading" })}
              className="markdown-image-loading-shimmer absolute inset-0 flex size-full items-center justify-center text-foreground-subtle"
              data-markdown-image-state="loading"
              role="status"
            >
              <ImageIcon aria-hidden="true" className="size-6" />
            </span>
          ) : null}
          <img
            // React Repeat the same img At this time, the outbreak of the old resources may be new src The processor.
            // Resource rebuilding nodes, ensure load/error Update only the image status that triggered the incident.
            key={displaySrc}
            alt={imageAlt}
            className={cn(
              imageThumbnailClassName,
              effectiveImageStatus === "loading" && "invisible",
              className,
            )}
            data-markdown-image=""
            data-streamdown="image"
            draggable={false}
            loading="lazy"
            onError={(event) => {
              // remote Markdown The image cannot be delivered directly to the browser rendering: no status when the load fails,
              // There is no runtime trail, and users can only see the empty area.
              setBrowserImageState({ source: displaySrc ?? "", status: "error" });
              logger.warn("[MarkdownImage] markdown Image upload failure", {
                source: sanitizeImageSourceForLog(displaySrc ?? ""),
              });
              onError?.(event);
            }}
            onLoad={(event) => {
              setBrowserImageState({ source: displaySrc ?? "", status: "loaded" });
              onLoad?.(event);
            }}
            src={displaySrc ?? undefined}
            {...props}
            style={mergedImgStyle}
            referrerPolicy={remoteSource ? "no-referrer" : props.referrerPolicy}
          />
        </button>
        {canShowQuickActions && displaySrc ? (
          <span
            className="pointer-events-none absolute top-1.5 right-1.5 z-10 flex items-center gap-0.5 rounded-md border border-border bg-popover/90 px-1 py-0.5 opacity-0 shadow-xs backdrop-blur-xs transition-opacity group-hover/markdown-image:pointer-events-auto group-hover/markdown-image:opacity-100 group-focus-within/markdown-image:pointer-events-auto group-focus-within/markdown-image:opacity-100"
            data-markdown-image-actions=""
          >
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Copy image"
              title="Copy image"
              data-markdown-image-copy=""
              onClick={() => void copyMediaImageToClipboard(displaySrc)}
            >
              <CopyIcon className="size-3.5" />
            </Button>
            <Button
              type="button"
              size="icon-sm"
              variant="ghost"
              aria-label="Save image"
              title="Save image"
              data-markdown-image-save=""
              onClick={() => void saveMediaSourceFile({ src: displaySrc, suggestedName: saveSuggestedName }, platform)}
            >
              <DownloadIcon className="size-3.5" />
            </Button>
            {localImageLink && platform?.localFileAction ? (
              <Button
                type="button"
                size="icon-sm"
                variant="ghost"
                aria-label="Show in Finder"
                title="Show in Finder"
                data-markdown-image-reveal=""
                onClick={() => void revealLocalMediaFile(localImageLink.path, platform)}
              >
                <FolderOpenIcon className="size-3.5" />
              </Button>
            ) : null}
          </span>
        ) : null}
      </span>
      <ImagePreviewDialog
        initialIndex={previewIndex}
        items={previewItems}
        onOpenChange={handlePreviewOpenChange}
        open={previewOpen}
      />
    </>
  );
}

/**
 * Remote http(s) Markdown images are not fetched automatically: the URL itself can carry data out of
 * the conversation. The placeholder names the host and loads the image only after an explicit click.
 */
function RemoteMarkdownImagePlaceholder({
  className,
  conversationId,
  source,
}: {
  className?: string;
  conversationId?: string;
  source: RemoteMarkdownImageSource;
}) {
  const { intl } = useOrvletIntl();
  return (
    <span
      className={cn(
        "inline-flex max-w-full flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5 align-middle text-ui-base text-foreground-subtle",
        className,
      )}
      data-markdown-remote-image="blocked"
      title={source.url}
    >
      <ImageIcon aria-hidden="true" className="size-4 shrink-0" />
      <span className="min-w-0 truncate">
        {intl.formatMessage({ id: "markdown.remoteImage.blocked" }, { host: source.host })}
      </span>
      <Button
        data-markdown-remote-image-load=""
        onClick={() => approveRemoteMarkdownImage(conversationId, source)}
        size="sm"
        type="button"
        variant="outline"
      >
        {intl.formatMessage({ id: "markdown.remoteImage.load" })}
      </Button>
      <Button
        data-markdown-remote-image-load-host=""
        onClick={() => approveRemoteMarkdownImageHost(conversationId, source.host)}
        size="sm"
        type="button"
        variant="ghost"
      >
        {intl.formatMessage({ id: "markdown.remoteImage.loadAllFromHost" }, { host: source.host })}
      </Button>
    </span>
  );
}
