"use client";

import {
  ArrowLeftIcon,
  ArrowRightIcon,
  CopyIcon,
  DownloadIcon,
  MinusIcon,
  PauseIcon,
  PencilIcon,
  PlayIcon,
  PlusIcon,
  StepBackIcon,
  StepForwardIcon,
  XIcon,
} from "lucide-react";
import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  WheelEvent as ReactWheelEvent,
} from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ImagePreviewEditorSurface,
  type ImagePreviewNavigationGuard,
} from "@/image-preview-editor/index.js";
import {
  clampViewerScale,
  DEFAULT_VIDEO_FRAME_SECONDS,
  estimateFrameSeconds,
  frameSecondsFromPlaybackQuality,
  isLocalMediaSource,
  mediaViewerKeyAction,
  nextPlaybackRate,
  stepVideoFrame,
  toggleZoomAtPoint,
  VIDEO_PLAYBACK_RATES,
  VIEWER_MAX_SCALE,
  VIEWER_MIN_SCALE,
  zoomAtPoint,
} from "@/components/ai-elements/mediaViewerControls.js";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogClose, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export interface ImagePreviewDialogItem {
  alt: string;
  error?: boolean;
  filename?: string;
  loading?: boolean;
  mediaType?: string;
  src?: string;
}

interface PreviewOffset {
  x: number;
  y: number;
}

interface PreviewSize {
  height: number;
  width: number;
}

const defaultPreviewOffset: PreviewOffset = { x: 0, y: 0 };
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
/** A local video is read into memory for Save; larger files are refused with the size error. */
const MAX_VIDEO_SAVE_BYTES = 512 * 1024 * 1024;

const videoExtensionByMediaType: Record<string, string> = {
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-matroska": "mkv",
};

const imageExtensionByMediaType: Record<string, string> = {
  "image/avif": "avif",
  "image/gif": "gif",
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/svg+xml": "svg",
  "image/webp": "webp",
};

export function clampImagePreviewOffset(
  offset: PreviewOffset,
  scale: number,
  imageSize: PreviewSize,
  viewportSize: PreviewSize,
): PreviewOffset {
  const maxX = Math.max(0, (imageSize.width * scale - viewportSize.width) / 2);
  const maxY = Math.max(0, (imageSize.height * scale - viewportSize.height) / 2);
  return {
    x: maxX === 0 ? 0 : Math.min(maxX, Math.max(-maxX, offset.x)),
    y: maxY === 0 ? 0 : Math.min(maxY, Math.max(-maxY, offset.y)),
  };
}

function safeDownloadBaseName(item: ImagePreviewDialogItem) {
  return (
    (item.filename || item.alt)
      .trim()
      .replace(/\.[a-z0-9]+$/iu, "")
      .replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "-")
      .slice(0, 80) || "image"
  );
}

class ImageDownloadError extends Error {
  constructor(readonly code: "download_failed" | "file_too_large") {
    super(code);
  }
}

function isHttpSource(value: string) {
  return value.startsWith("http://") || value.startsWith("https://");
}

export function sanitizeImageSourceForLog(source: string) {
  if (source.startsWith("data:")) return "data-url";
  try {
    const url = new URL(source);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return "invalid-url";
  }
}

async function readBoundedImageBlob(source: string, maxBytes = MAX_DOWNLOAD_BYTES) {
  const controller = new AbortController();
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  try {
    const response = await fetch(source, { signal: controller.signal });
    if (!response.ok || !response.body) throw new ImageDownloadError("download_failed");
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      throw new ImageDownloadError("file_too_large");
    }

    reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let receivedBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      receivedBytes += value.byteLength;
      if (receivedBytes > maxBytes) {
        // Web downloads must be aborted during the read, instead of waiting for response.blob() to fill up the renderer's memory.
        controller.abort();
        throw new ImageDownloadError("file_too_large");
      }
      chunks.push(value);
    }
    if (receivedBytes === 0) throw new ImageDownloadError("download_failed");
    const bytes = new Uint8Array(receivedBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new Blob([bytes.buffer], {
      type: response.headers.get("content-type") ?? "application/octet-stream",
    });
  } finally {
    controller.abort();
    await reader?.cancel().catch(() => undefined);
  }
}

function startBrowserNativeDownload(source: string) {
  const link = document.createElement("a");
  link.href = source;
  link.rel = "noopener noreferrer";
  link.target = "_blank";
  document.body.appendChild(link);
  link.click();
  link.remove();
}

export function ImagePreviewDialog({
  dialogTestId,
  imageTestId,
  initialIndex,
  items,
  onActiveIndexChange,
  onOpenChange,
  open,
}: {
  dialogTestId?: string;
  imageTestId?: string;
  initialIndex: number;
  items: readonly ImagePreviewDialogItem[];
  onActiveIndexChange?: (index: number) => void;
  onOpenChange: (open: boolean) => void;
  open: boolean;
}) {
  const { intl } = useOrvletIntl();
  const platform = useOptionalPlatform();
  const [activeIndex, setActiveIndex] = useState(initialIndex);
  const [previewScale, setPreviewScale] = useState(1);
  const [previewOffset, setPreviewOffset] = useState(defaultPreviewOffset);
  const [isDownloading, setIsDownloading] = useState(false);
  const [isAnnotating, setIsAnnotating] = useState(false);
  const [videoState, setVideoState] = useState<"loading" | "ready" | "unsupported">("loading");
  const navigationGuardRef = useRef<ImagePreviewNavigationGuard | null>(null);
  const previewViewportRef = useRef<HTMLDivElement>(null);
  const previewImageRef = useRef<HTMLImageElement>(null);
  const previewVideoRef = useRef<HTMLVideoElement>(null);
  const previewPointersRef = useRef(new Map<number, PreviewOffset>());
  const dragStartRef = useRef<{
    offset: PreviewOffset;
    pointer: PreviewOffset;
  } | null>(null);
  const pinchStartRef = useRef<{ distance: number; scale: number } | null>(null);
  const activeItem = items[activeIndex];
  const activeItemIsVideo = activeItem?.mediaType?.startsWith("video/") === true;
  const hasMultiple = items.length > 1;

  const handleNavigationGuardChange = useCallback((guard: ImagePreviewNavigationGuard | null) => {
    navigationGuardRef.current = guard;
  }, []);

  const runWithNavigationGuard = useCallback((proceed: () => void) => {
    const guard = navigationGuardRef.current;
    if (guard) {
      guard(proceed);
    } else {
      proceed();
    }
  }, []);

  const handleDialogOpenChange = useCallback(
    (nextOpen: boolean) => {
      if (nextOpen) {
        onOpenChange(true);
        return;
      }
      runWithNavigationGuard(() => {
        setIsAnnotating(false);
        onOpenChange(false);
      });
    },
    [onOpenChange, runWithNavigationGuard],
  );

  const resetPreviewTransform = () => {
    const viewport = previewViewportRef.current;
    if (viewport) {
      for (const pointerId of previewPointersRef.current.keys()) {
        if (viewport.hasPointerCapture(pointerId)) {
          viewport.releasePointerCapture(pointerId);
        }
      }
    }
    previewPointersRef.current.clear();
    dragStartRef.current = null;
    pinchStartRef.current = null;
    setPreviewScale(1);
    setPreviewOffset(defaultPreviewOffset);
  };

  const navigate = (direction: -1 | 1) => {
    if (items.length <= 1) return;
    runWithNavigationGuard(() => {
      const next = (activeIndex + direction + items.length) % items.length;
      setIsAnnotating(false);
      setActiveIndex(next);
      onActiveIndexChange?.(next);
      resetPreviewTransform();
    });
  };

  useEffect(() => {
    if (!open) {
      setIsAnnotating(false);
      return;
    }
    setActiveIndex(Math.min(Math.max(initialIndex, 0), Math.max(items.length - 1, 0)));
    setIsAnnotating(false);
    resetPreviewTransform();
  }, [initialIndex, items.length, open]);

  useEffect(() => {
    setVideoState("loading");
  }, [activeIndex, activeItem?.src, open]);

  useEffect(() => {
    return () => {
      // When the media gallery detaches a video, the old player may keep decoding or playing; a manifest suspension is needed,
      // so that mixed image/video navigation keeps only the current playback lifecycle.
      previewVideoRef.current?.pause();
    };
  }, [activeIndex, open]);

  // Video controls (specs/media-viewer.md): play state, rate and the decoder's frame cadence.
  const [videoPlaying, setVideoPlaying] = useState(false);
  const [playbackRate, setPlaybackRate] = useState(1);
  const frameSecondsRef = useRef(DEFAULT_VIDEO_FRAME_SECONDS);
  // Set once the decoder's frame count fixed the interval, or a seek made that count unusable.
  const frameMeasureRef = useRef<"pending" | "decoder" | "seeked">("pending");
  useEffect(() => {
    setVideoPlaying(false);
    setPlaybackRate(1);
    frameSecondsRef.current = DEFAULT_VIDEO_FRAME_SECONDS;
    frameMeasureRef.current = "pending";
  }, [activeIndex, activeItem?.src, open]);

  // The presented-frame times give the real frame duration for one-frame steps.
  const sampleVideoFrames = (video: HTMLVideoElement) => {
    type FrameCallbackVideo = HTMLVideoElement & {
      requestVideoFrameCallback?: (callback: (now: number, metadata: { mediaTime: number }) => void) => number;
    };
    const frameVideo = video as FrameCallbackVideo;
    if (typeof frameVideo.requestVideoFrameCallback !== "function") return;
    const times: number[] = [];
    const onFrame = (_now: number, metadata: { mediaTime: number }) => {
      times.push(metadata.mediaTime);
      if (frameMeasureRef.current !== "decoder") frameSecondsRef.current = estimateFrameSeconds(times);
      if (times.length < 30 && previewVideoRef.current === video) frameVideo.requestVideoFrameCallback?.(onFrame);
    };
    frameVideo.requestVideoFrameCallback(onFrame);
  };

  const stepFrame = (direction: -1 | 1) => {
    const video = previewVideoRef.current;
    if (!video) return;
    video.pause();
    // Decoded-frame count over continuous playback from the start, before any seek, is the most
    // direct measure; it is taken once, because seeking decodes extra frames.
    if (frameMeasureRef.current === "pending" && video.played.length === 1 && video.played.start(0) === 0) {
      const measured = frameSecondsFromPlaybackQuality(
        video.getVideoPlaybackQuality?.().totalVideoFrames ?? 0,
        video.played.end(0),
      );
      if (measured) {
        frameSecondsRef.current = measured;
        frameMeasureRef.current = "decoder";
      }
    }
    if (frameMeasureRef.current === "pending") frameMeasureRef.current = "seeked";
    video.currentTime = stepVideoFrame(video.currentTime, direction, frameSecondsRef.current, video.duration);
  };

  const applyPlaybackRate = (rate: number) => {
    setPlaybackRate(rate);
    if (previewVideoRef.current) previewVideoRef.current.playbackRate = rate;
  };

  const togglePlay = () => {
    const video = previewVideoRef.current;
    if (!video) return;
    if (video.paused) void video.play().catch(() => undefined);
    else video.pause();
  };

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") return navigate(-1);
      if (event.key === "ArrowRight") return navigate(1);
      if (isAnnotating || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.target instanceof Element && event.target.closest("input, select, textarea")) return;
      const action = mediaViewerKeyAction(event.key, activeItemIsVideo);
      if (!action) return;
      event.preventDefault();
      if (action === "frameBack") stepFrame(-1);
      else if (action === "frameForward") stepFrame(1);
      else if (action === "togglePlay") togglePlay();
      else if (action === "slower") applyPlaybackRate(nextPlaybackRate(playbackRate, -1));
      else if (action === "faster") applyPlaybackRate(nextPlaybackRate(playbackRate, 1));
      else if (action === "zoomIn") changePreviewScale(0.5);
      else if (action === "zoomOut") changePreviewScale(-0.5);
      else resetPreviewTransform();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeIndex, activeItemIsVideo, isAnnotating, items.length, open, playbackRate, previewScale]);

  const clampPreviewOffset = (offset: PreviewOffset, scale: number) => {
    const image = previewImageRef.current;
    const viewport = previewViewportRef.current;
    if (!image || !viewport) return defaultPreviewOffset;
    return clampImagePreviewOffset(
      offset,
      scale,
      { height: image.offsetHeight, width: image.offsetWidth },
      { height: viewport.clientHeight, width: viewport.clientWidth },
    );
  };

  useEffect(() => {
    if (!open) return;
    const clampCurrentOffset = () => {
      setPreviewOffset((current) => clampPreviewOffset(current, previewScale));
    };
    window.addEventListener("resize", clampCurrentOffset);
    return () => window.removeEventListener("resize", clampCurrentOffset);
  }, [open, previewScale]);

  const changePreviewScale = (delta: number) => {
    const nextScale = clampViewerScale(previewScale + delta);
    setPreviewScale(nextScale);
    setPreviewOffset((current) => clampPreviewOffset(current, nextScale));
  };

  /** The pointer relative to the viewport centre, the transform origin of the image. */
  const pointerFromViewportCentre = (clientX: number, clientY: number) => {
    const rect = previewViewportRef.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return { x: clientX - (rect.left + rect.width / 2), y: clientY - (rect.top + rect.height / 2) };
  };

  const handleDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const next = toggleZoomAtPoint(
      { scale: previewScale, offset: previewOffset },
      pointerFromViewportCentre(event.clientX, event.clientY),
    );
    setPreviewScale(next.scale);
    setPreviewOffset(clampPreviewOffset(next.offset, next.scale));
  };

  // Pinch on a trackpad arrives as a wheel event with ctrlKey; zoom at the pointer.
  const handleWheel = (event: ReactWheelEvent<HTMLDivElement>) => {
    if (!event.ctrlKey && !event.metaKey) return;
    const next = zoomAtPoint(
      { scale: previewScale, offset: previewOffset },
      previewScale * Math.exp(-event.deltaY / 200),
      pointerFromViewportCentre(event.clientX, event.clientY),
    );
    setPreviewScale(next.scale);
    setPreviewOffset(clampPreviewOffset(next.offset, next.scale));
  };

  const handlePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.currentTarget.setPointerCapture(event.pointerId);
    const pointer = { x: event.clientX, y: event.clientY };
    previewPointersRef.current.set(event.pointerId, pointer);
    if (previewPointersRef.current.size === 1) {
      dragStartRef.current = { offset: previewOffset, pointer };
      pinchStartRef.current = null;
      return;
    }
    const [first, second] = Array.from(previewPointersRef.current.values());
    if (!first || !second) return;
    const distance = Math.hypot(second.x - first.x, second.y - first.y);
    if (distance === 0) return;
    pinchStartRef.current = { distance, scale: previewScale };
  };

  const handlePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!previewPointersRef.current.has(event.pointerId)) return;
    previewPointersRef.current.set(event.pointerId, {
      x: event.clientX,
      y: event.clientY,
    });
    const pointers = Array.from(previewPointersRef.current.values());
    if (pointers.length >= 2) {
      const [first, second] = pointers;
      if (!first || !second || !pinchStartRef.current) return;
      const distance = Math.hypot(second.x - first.x, second.y - first.y);
      const nextScale = Math.min(
        VIEWER_MAX_SCALE,
        Math.max(VIEWER_MIN_SCALE, pinchStartRef.current.scale * (distance / pinchStartRef.current.distance)),
      );
      setPreviewScale(nextScale);
      setPreviewOffset((current) => clampPreviewOffset(current, nextScale));
      return;
    }
    const dragStart = dragStartRef.current;
    const pointer = pointers[0];
    if (!dragStart || !pointer) return;
    setPreviewOffset(
      clampPreviewOffset(
        {
          x: dragStart.offset.x + pointer.x - dragStart.pointer.x,
          y: dragStart.offset.y + pointer.y - dragStart.pointer.y,
        },
        previewScale,
      ),
    );
  };

  const handlePointerEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    // Showing release image pull capture; the remaining capture follows hover/click to the end of the viewpoint rather than the floating button.
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    previewPointersRef.current.delete(event.pointerId);
    pinchStartRef.current = null;
    const remainingPointer = Array.from(previewPointersRef.current.values())[0];
    dragStartRef.current = remainingPointer
      ? { offset: previewOffset, pointer: remainingPointer }
      : null;
  };

  /** Copy: the image, or the current video frame, as PNG on the clipboard; read from local bytes only. */
  const copyActiveMedia = async () => {
    if (!activeItem?.src) return;
    try {
      let png: Blob | null = null;
      if (activeItemIsVideo) {
        const video = previewVideoRef.current;
        if (!video || video.videoWidth === 0) throw new Error("no_frame");
        const canvas = document.createElement("canvas");
        canvas.width = video.videoWidth;
        canvas.height = video.videoHeight;
        canvas.getContext("2d")?.drawImage(video, 0, 0);
        png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      } else {
        const image = previewImageRef.current;
        if (!image || image.naturalWidth === 0) throw new Error("not_loaded");
        const canvas = document.createElement("canvas");
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        canvas.getContext("2d")?.drawImage(image, 0, 0);
        png = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
      }
      if (!png) throw new Error("encode_failed");
      await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
      toast(intl.formatMessage({ id: "mediaViewer.copied" }));
    } catch (error) {
      logger.warn("[ImagePreviewDialog] Copy failed", {
        src: sanitizeImageSourceForLog(activeItem.src),
        error: error instanceof Error ? error.message : String(error),
      });
      toast(intl.formatMessage({ id: "mediaViewer.copyFailed" }));
    }
  };

  const downloadActiveImage = async () => {
    if (!activeItem?.src || isDownloading) return;
    setIsDownloading(true);
    try {
      if (activeItemIsVideo) {
        // A local video is saved from the bytes the viewer already plays (no network request).
        if (!isLocalMediaSource(activeItem.src) || !platform?.saveFile) throw new Error("video_not_local");
        const blob = await readBoundedImageBlob(activeItem.src, MAX_VIDEO_SAVE_BYTES);
        const type = (activeItem.mediaType || blob.type).toLowerCase();
        const result = await platform.saveFile({
          data: await blob.arrayBuffer(),
          suggestedName: `${safeDownloadBaseName(activeItem)}.${videoExtensionByMediaType[type] ?? "mp4"}`,
        });
        if (result.canceled) return;
        if (!result.success || !result.path) throw new Error(result.error || "save_failed");
        toast(intl.formatMessage({ id: "markdownImage.downloadSucceeded" }, { path: result.path }));
        return;
      }
      if (platform?.saveFile && isHttpSource(activeItem.src)) {
        const result = await platform.saveFile({
          sourceUrl: activeItem.src,
          suggestedName: `${safeDownloadBaseName(activeItem)}.png`,
        });
        if (result.canceled) return;
        if (!result.success || !result.path) throw new Error(result.error || "save_failed");
        toast(intl.formatMessage({ id: "markdownImage.downloadSucceeded" }, { path: result.path }));
        return;
      }

      let blob: Blob;
      try {
        blob = await readBoundedImageBlob(activeItem.src);
      } catch (error) {
        if (
          !platform?.saveFile &&
          isHttpSource(activeItem.src) &&
          !(error instanceof ImageDownloadError && error.code === "file_too_large")
        ) {
          // <img> can show no CORS The resources, but fetch Unable to read; delivered to the browser original navigation to avoid false failure.
          startBrowserNativeDownload(activeItem.src);
          toast(intl.formatMessage({ id: "markdownImage.downloadStarted" }));
          return;
        }
        throw error;
      }
      const extension = imageExtensionByMediaType[blob.type.toLowerCase()] ?? "png";
      const filename = `${safeDownloadBaseName(activeItem)}.${extension}`;
      if (platform?.saveFile) {
        const result = await platform.saveFile({
          data: await blob.arrayBuffer(),
          suggestedName: filename,
        });
        if (result.canceled) return;
        if (!result.success || !result.path) throw new Error(result.error || "save_failed");
        toast(intl.formatMessage({ id: "markdownImage.downloadSucceeded" }, { path: result.path }));
        return;
      }
      const objectUrl = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = objectUrl;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(objectUrl);
      toast(intl.formatMessage({ id: "markdownImage.downloadStarted" }));
    } catch (error) {
      logger.warn("[ImagePreviewDialog] Photo download failed", {
        // Signature URL of userinfo/query/fragment Do not participate in discharges. Write to the persistence log is prohibited.
        src: sanitizeImageSourceForLog(activeItem.src),
        error: error instanceof Error ? error.message : String(error),
      });
      toast(intl.formatMessage({ id: "markdownImage.downloadFailed" }));
    } finally {
      setIsDownloading(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleDialogOpenChange}>
      <DialogContent
        aria-describedby={undefined}
        // Radix modal will be prohibited body Indicate event; the pre-view layer needs to be clearly restored to life and withdraw from it Electron Tracing the area.
        className="pointer-events-auto h-[calc(100dvh-1rem)] w-[calc(100vw-1rem)] max-w-none place-items-center gap-0 overflow-hidden border-0 bg-transparent p-10 shadow-none [app-region:no-drag] sm:h-[calc(100dvh-2rem)] sm:w-[calc(100vw-2rem)]"
        data-testid={dialogTestId}
        showCloseButton={false}
      >
        <DialogTitle className="sr-only">
          {activeItem?.alt || intl.formatMessage({ id: "chat.attachments.preview.title" })}
        </DialogTitle>
        <div className="pointer-events-auto absolute right-4 top-4 z-20 flex items-center gap-2 [app-region:no-drag] platform-mac-desktop:top-12">
          {!activeItemIsVideo && activeItem?.src ? (
            <Button
              type="button"
              aria-label="Annotate"
              aria-pressed={isAnnotating}
              className={cn(
                "rounded-full border border-border bg-background text-foreground shadow-md hover:bg-background/80",
                isAnnotating && "border-brand bg-accent text-foreground",
              )}
              data-testid="media-viewer-annotate"
              onClick={() => {
                if (isAnnotating) {
                  runWithNavigationGuard(() => setIsAnnotating(false));
                } else {
                  setIsAnnotating(true);
                }
              }}
              size="icon-md"
              variant="ghost"
            >
              <PencilIcon />
            </Button>
          ) : null}
          <Button
            type="button"
            aria-label={intl.formatMessage({
              id: activeItemIsVideo ? "mediaViewer.copyFrame" : "mediaViewer.copy",
            })}
            className="rounded-full border border-border bg-background text-foreground shadow-md hover:bg-background/80"
            data-testid="media-viewer-copy"
            disabled={!activeItem?.src}
            onClick={() => void copyActiveMedia()}
            size="icon-md"
            variant="ghost"
          >
            <CopyIcon />
          </Button>
          {!activeItemIsVideo || (activeItem?.src && isLocalMediaSource(activeItem.src)) ? (
            <Button
              type="button"
              aria-label={intl.formatMessage({ id: "markdownImage.download" })}
              className="rounded-full border border-border bg-background text-foreground shadow-md hover:bg-background/80"
              data-testid="media-viewer-save"
              disabled={!activeItem?.src || isDownloading}
              onClick={downloadActiveImage}
              size="icon-md"
              variant="ghost"
            >
              <DownloadIcon />
            </Button>
          ) : null}
          <DialogClose asChild>
            <Button
              type="button"
              aria-label={intl.formatMessage({ id: "common.close" })}
              className="rounded-full border border-border bg-background text-foreground shadow-md hover:bg-background/80"
              size="icon-md"
              variant="ghost"
            >
              <XIcon />
            </Button>
          </DialogClose>
        </div>
        {hasMultiple ? (
          <>
            <Button
              type="button"
              aria-label={intl.formatMessage({ id: "markdownImage.previous" })}
              className="pointer-events-auto absolute left-4 top-1/2 z-20 -translate-y-1/2 rounded-full border border-border bg-background text-foreground shadow-md [app-region:no-drag] hover:bg-background/80"
              onClick={() => navigate(-1)}
              size="icon-md"
              variant="ghost"
            >
              <ArrowLeftIcon />
            </Button>
            <Button
              type="button"
              aria-label={intl.formatMessage({ id: "markdownImage.next" })}
              className="pointer-events-auto absolute right-4 top-1/2 z-20 -translate-y-1/2 rounded-full border border-border bg-background text-foreground shadow-md [app-region:no-drag] hover:bg-background/80"
              onClick={() => navigate(1)}
              size="icon-md"
              variant="ghost"
            >
              <ArrowRightIcon />
            </Button>
          </>
        ) : null}
        {activeItem ? (
          activeItemIsVideo ? (
            <div className="flex size-full min-h-0 min-w-0 items-center justify-center overflow-hidden pb-12">
              {activeItem.src ? (
                videoState === "unsupported" ? (
                  <p
                    className="max-w-xl px-6 text-center text-ui-base text-foreground-subtle"
                    role="alert"
                  >
                    {intl.formatMessage({
                      id: "chat.attachments.preview.videoUnsupported",
                    })}
                  </p>
                ) : (
                  <>
                    {videoState === "loading" ? (
                      <p className="text-ui-base text-foreground-subtle" role="status">
                        {intl.formatMessage({
                          id: "chat.attachments.preview.videoLoading",
                        })}
                      </p>
                    ) : null}
                    {/* can be sent video MIME Not guaranteed at present Chromium can disconnect the container or codec;
                Unfortunately, the failure is only present gallery item,You cannot close the preview or affect the neighboring media. */}
                    <video
                      controls
                      playsInline
                      className={cn(
                        "max-h-full max-w-full rounded-xl border border-border bg-background shadow-2xl",
                        videoState === "loading" && "invisible absolute",
                      )}
                      data-testid="media-viewer-video"
                      onError={() => setVideoState("unsupported")}
                      onLoadedMetadata={(event) => {
                        setVideoState("ready");
                        event.currentTarget.playbackRate = playbackRate;
                        sampleVideoFrames(event.currentTarget);
                      }}
                      onPause={() => setVideoPlaying(false)}
                      onPlay={(event) => {
                        setVideoPlaying(true);
                        sampleVideoFrames(event.currentTarget);
                      }}
                      onRateChange={(event) => setPlaybackRate(event.currentTarget.playbackRate)}
                      onSeeking={() => {
                        if (frameMeasureRef.current === "pending") frameMeasureRef.current = "seeked";
                      }}
                      ref={previewVideoRef}
                      src={activeItem.src}
                    />
                  </>
                )
              ) : activeItem.error ? (
                <p className="px-6 text-center text-ui-base text-destructive" role="alert">
                  {intl.formatMessage({
                    id: "chat.attachments.preview.videoUnavailable",
                  })}
                </p>
              ) : activeItem.loading ? (
                <p className="text-ui-base text-foreground-subtle" role="status">
                  {intl.formatMessage({
                    id: "chat.attachments.preview.videoLoading",
                  })}
                </p>
              ) : null}
            </div>
          ) : activeItem.src ? (
            isAnnotating ? (
              <ImagePreviewEditorSurface
                key={`${activeIndex}:${activeItem.src}`}
                src={activeItem.src}
                alt={activeItem.alt}
                filename={activeItem.filename}
                imageTestId={imageTestId}
                onSaved={() => {
                  setIsAnnotating(false);
                  onOpenChange(false);
                }}
                onExit={() => setIsAnnotating(false)}
                onNavigationGuardChange={handleNavigationGuardChange}
              />
            ) : (
              <div
                className="flex size-full min-h-0 min-w-0 touch-none cursor-grab items-center justify-center overflow-hidden active:cursor-grabbing"
                onPointerCancel={handlePointerEnd}
                onPointerDown={handlePointerDown}
                onLostPointerCapture={handlePointerEnd}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerEnd}
                onDoubleClick={handleDoubleClick}
                onWheel={handleWheel}
                data-testid="media-viewer-viewport"
                ref={previewViewportRef}
              >
                <img
                  alt={activeItem.alt}
                  className="max-h-full max-w-full select-none rounded-xl border border-border bg-background object-contain shadow-2xl"
                  data-testid={imageTestId}
                  draggable={false}
                  onLoad={resetPreviewTransform}
                  ref={previewImageRef}
                  src={activeItem.src}
                  style={{
                    transform: `translate3d(${previewOffset.x}px, ${previewOffset.y}px, 0) scale(${previewScale})`,
                  }}
                />
              </div>
            )
          ) : null
        ) : null}
        {!activeItemIsVideo && !isAnnotating ? (
          <div className="pointer-events-auto absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-2 rounded-full border border-popover-border bg-popover/95 p-1 shadow-md [app-region:no-drag]">
            <Button
              type="button"
              aria-label={intl.formatMessage({ id: "markdownImage.zoomOut" })}
              className="rounded-full"
              disabled={previewScale <= VIEWER_MIN_SCALE}
              onClick={() => changePreviewScale(-0.5)}
              size="icon-sm"
              variant="ghost"
            >
              <MinusIcon />
            </Button>
            <span
              className="min-w-12 text-center text-ui-base text-foreground"
              data-testid="media-viewer-zoom-level"
            >
              {Math.round(previewScale * 100)}%
            </span>
            <Button
              type="button"
              aria-label={intl.formatMessage({ id: "markdownImage.zoomIn" })}
              className="rounded-full"
              disabled={previewScale >= VIEWER_MAX_SCALE}
              onClick={() => changePreviewScale(0.5)}
              size="icon-sm"
              variant="ghost"
            >
              <PlusIcon />
            </Button>
          </div>
        ) : activeItem?.src && videoState === "ready" ? (
          <div
            className="pointer-events-auto absolute bottom-4 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-popover-border bg-popover/95 p-1 shadow-md [app-region:no-drag]"
            data-testid="media-viewer-video-controls"
          >
            <Button
              type="button"
              aria-label={intl.formatMessage({ id: "mediaViewer.previousFrame" })}
              className="rounded-full"
              onClick={() => stepFrame(-1)}
              size="icon-sm"
              variant="ghost"
            >
              <StepBackIcon />
            </Button>
            <Button
              type="button"
              aria-label={intl.formatMessage({ id: videoPlaying ? "mediaViewer.pause" : "mediaViewer.play" })}
              className="rounded-full"
              onClick={togglePlay}
              size="icon-sm"
              variant="ghost"
            >
              {videoPlaying ? <PauseIcon /> : <PlayIcon />}
            </Button>
            <Button
              type="button"
              aria-label={intl.formatMessage({ id: "mediaViewer.nextFrame" })}
              className="rounded-full"
              onClick={() => stepFrame(1)}
              size="icon-sm"
              variant="ghost"
            >
              <StepForwardIcon />
            </Button>
            <Select onValueChange={(nextValue) => applyPlaybackRate(Number(nextValue))} value={String(playbackRate)}>
<SelectTrigger size="sm" className="h-7" aria-label={intl.formatMessage({ id: "mediaViewer.speed" })} data-testid="media-viewer-speed">
<SelectValue />
</SelectTrigger>
<SelectContent>
              {VIDEO_PLAYBACK_RATES.map((rate) => (
                <SelectItem value={String(rate)} key={rate}>
                  {`${rate}×`}
                </SelectItem>
              ))}
            </SelectContent>
</Select>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
