import { lazy, Suspense, useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import type { PdfViewerLabels, PdfViewerSource } from "@/components/ui/pdf-viewer.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { attachmentPreviewKind, textPreviewFromBytes } from "@orvlet/shared/attachment-preview-kind";

// react-pdf/pdfjs The browser depends on the module import phase DOMMatrix; The dialog list will also contain this component,
// causes Node Testing and not PDF The dialogue triggers exclusive dependence on the browser before actually opening the preview. Only rendering PDF and time to be charged,
// Keep the picture/The video branch’s loading behavior is unchanged while avoiding unconditional dialogue modules PDF.js The side effects.
const LazyPdfViewer = lazy(async () => {
  const module = await import("@/components/ui/pdf-viewer.js");
  return { default: module.PdfViewer };
});

export interface ChatMediaAttachmentPreviewTarget {
  filename: string;
  mediaType: string;
  url?: string;
  pdfSource?: PdfViewerSource;
}

export function ChatMediaAttachmentPreviewDialog({
  attachment,
  open,
  onOpenChange,
  loading = false,
  error = false,
}: {
  attachment: ChatMediaAttachmentPreviewTarget | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  loading?: boolean;
  error?: boolean;
}) {
  const { intl } = useOrvletIntl();
  const isVideo = attachment?.mediaType.startsWith("video/") === true;
  const isPdf = attachment?.mediaType.split(";", 1)[0]?.trim().toLowerCase() === "application/pdf";
  const previewKind = attachment ? attachmentPreviewKind(attachment.mediaType, attachment.filename) : undefined;
  const isAudio = previewKind === "audio";
  const isText = previewKind === "text";
  const [textState, setTextState] = useState<{ status: "loading" } | { status: "error" } | { status: "ready"; text: string; truncated: boolean }>({ status: "loading" });
  useEffect(() => {
    if (!open || !isText || !attachment?.url) return;
    const controller = new AbortController();
    setTextState({ status: "loading" });
    fetch(attachment.url, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error(String(response.status));
        const preview = textPreviewFromBytes(new Uint8Array(await response.arrayBuffer()));
        setTextState({ status: "ready", ...preview });
      })
      .catch(() => {
        if (!controller.signal.aborted) setTextState({ status: "error" });
      });
    return () => controller.abort();
  }, [attachment?.url, isText, open]);
  const [videoState, setVideoState] = useState<"loading" | "ready" | "unsupported">("loading");
  useEffect(() => {
    setVideoState("loading");
  }, [attachment?.mediaType, attachment?.url, open]);
  const title = intl.formatMessage({
    id: "chat.attachments.preview.title",
  });
  const loadingLabel = intl.formatMessage({
    id: isVideo
      ? "chat.attachments.preview.videoLoading"
      : isPdf
        ? "chat.attachments.preview.pdfLoading"
        : "chat.attachments.preview.loading",
  });
  const unavailableLabel = intl.formatMessage({
    id: isVideo
      ? "chat.attachments.preview.videoUnavailable"
      : isPdf
        ? "chat.attachments.preview.pdfUnavailable"
        : "chat.attachments.preview.unavailable",
  });
  const unsupportedVideoLabel = intl.formatMessage({
    id: "chat.attachments.preview.videoUnsupported",
  });
  const pdfViewerLabels: Partial<PdfViewerLabels> | undefined = isPdf
    ? {
        loading: loadingLabel,
        loadError: unavailableLabel,
        noData: intl.formatMessage({ id: "codeViewer.pdf.noData" }),
        previousPage: intl.formatMessage({ id: "codeViewer.pdf.previousPage" }),
        nextPage: intl.formatMessage({ id: "codeViewer.pdf.nextPage" }),
        pageInput: intl.formatMessage({ id: "codeViewer.pdf.pageInput" }),
        zoomIn: intl.formatMessage({ id: "codeViewer.pdf.zoomIn" }),
        zoomOut: intl.formatMessage({ id: "codeViewer.pdf.zoomOut" }),
      }
    : undefined;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="rounded-xl max-w-5xl gap-0 overflow-hidden p-0" showCloseButton>
        <DialogHeader className="gap-1 border-b border-popover-border px-4 py-3 pr-12">
          <DialogTitle className="truncate">{attachment?.filename ?? title}</DialogTitle>
          <DialogDescription className="truncate text-ui-base">
            {attachment?.mediaType ?? title}
          </DialogDescription>
        </DialogHeader>
        <div className="flex max-h-[72vh] min-h-64 items-center justify-center bg-background-alt p-4">
          {attachment?.pdfSource || attachment?.url ? (
            isPdf ? (
              <Suspense
                fallback={
                  <p className="text-ui-base text-muted-foreground" role="status">
                    {loadingLabel}
                  </p>
                }
              >
                <LazyPdfViewer
                  source={attachment.pdfSource ?? attachment.url!}
                  className="h-[calc(72vh-2rem)] w-full"
                  labels={pdfViewerLabels}
                />
              </Suspense>
            ) : isAudio ? (
              <audio controls data-attachment-audio-preview="" className="w-full max-w-xl" src={attachment.url} />
            ) : isText ? (
              textState.status === "ready" ? (
                <div className="flex max-h-[calc(72vh-2rem)] w-full flex-col gap-2">
                  <pre
                    data-attachment-text-preview=""
                    className="min-h-0 flex-1 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-background p-3 text-ui-base"
                  >
                    {textState.text}
                  </pre>
                  {textState.truncated ? (
                    <p className="text-ui-sm text-muted-foreground" role="status">
                      Showing the first 256 KiB. The attachment is larger.
                    </p>
                  ) : null}
                </div>
              ) : textState.status === "error" ? (
                <p className="px-6 text-center text-ui-base text-destructive" role="alert">
                  {unavailableLabel}
                </p>
              ) : (
                <p className="text-ui-base text-muted-foreground" role="status">
                  {loadingLabel}
                </p>
              )
            ) : isVideo ? (
              videoState === "unsupported" ? (
                <p
                  className="max-w-xl px-6 text-center text-ui-base text-muted-foreground"
                  role="alert"
                >
                  {unsupportedVideoLabel}
                </p>
              ) : (
                <>
                  {videoState === "loading" ? (
                    <p className="text-ui-base text-muted-foreground" role="status">
                      {loadingLabel}
                    </p>
                  ) : null}
                  {/* MIME It is not present to the present Chromium can dissolve the container or codec;
                  media error Only receiving the preview status, cannot reverse modifying the attachment or send the facts. */}
                  <video
                    controls
                    playsInline
                    className={`max-h-[calc(72vh-2rem)] max-w-full rounded-lg ${
                      videoState === "loading" ? "invisible absolute" : ""
                    }`}
                    src={attachment.url}
                    onLoadedMetadata={() => setVideoState("ready")}
                    onError={() => setVideoState("unsupported")}
                  />
                </>
              )
            ) : (
              <img
                alt={attachment.filename}
                className="max-h-[calc(72vh-2rem)] max-w-full rounded-lg object-contain"
                src={attachment.url}
              />
            )
          ) : error ? (
            <p className="px-6 text-center text-ui-base text-destructive" role="alert">
              {unavailableLabel}
            </p>
          ) : loading ? (
            <p className="text-ui-base text-muted-foreground" role="status">
              {loadingLabel}
            </p>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
