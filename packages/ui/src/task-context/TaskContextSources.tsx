import { useEffect, useState } from "react";
import { FileText, ImageIcon, Paperclip } from "lucide-react";
import type { ConversationTransport } from "@/v4/transport.js";
import type { TaskContextSource } from "./taskContextModel.js";

export interface TaskContextSourcePreview {
  src: string;
  filename: string;
  mediaType: string;
  blob?: Blob;
}

/** Uses the same scoped attachment reader as conversation rows; URLs live only with the tile. */
export function TaskContextSourceTile({ source, sessionId, readAttachment, onPreview, onAttach, attachDisabledReason }: {
  source: TaskContextSource;
  sessionId: string;
  readAttachment?: ConversationTransport["attachmentRead"];
  onPreview: (preview: TaskContextSourcePreview) => void;
  onAttach?: (source: TaskContextSource) => void;
  attachDisabledReason?: string;
}) {
  const [preview, setPreview] = useState<TaskContextSourcePreview | null>(null);
  const [unavailable, setUnavailable] = useState(false);
  const canPreview = source.mime.startsWith("image/") && source.bytes <= 8 * 1024 * 1024;
  useEffect(() => {
    setPreview(null);
    setUnavailable(false);
    if (!canPreview || !readAttachment) return;
    const controller = new AbortController();
    let ownedUrl: string | null = null;
    void readAttachment({ sessionId, ref: source.previewRef ?? source.ref, signal: controller.signal }).then((result) => {
      if (controller.signal.aborted) return;
      if (!result.mediaType.startsWith("image/")) { setUnavailable(true); return; }
      // Image reads must not introduce a new website fetch into a task metadata surface.
      if ("url" in result && !/^(?:blob:|data:image\/|orvlet-media:)/u.test(result.url)) {
        setUnavailable(true);
        return;
      }
      const blob = "url" in result ? undefined : new Blob([Uint8Array.from(result.bytes)], { type: result.mediaType });
      const src = "url" in result ? result.url : URL.createObjectURL(blob!);
      if (!("url" in result)) ownedUrl = src;
      setPreview({ src, filename: source.fileName, mediaType: result.mediaType, ...(blob ? { blob } : {}) });
    }, () => { if (!controller.signal.aborted) setUnavailable(true); });
    return () => { controller.abort(); if (ownedUrl) URL.revokeObjectURL(ownedUrl); };
  }, [canPreview, readAttachment, sessionId, source.fileName, source.previewRef, source.ref]);

  const content = <>
    <span className="flex h-16 w-full items-center justify-center overflow-hidden rounded-md border border-border/60 bg-surface">
      {preview ? <img src={preview.src} alt="" className="size-full object-cover" /> : source.mime.startsWith("image/") ? <ImageIcon className="size-5 text-foreground-subtlest" /> : <FileText className="size-5 text-foreground-subtlest" />}
    </span>
    <span className="block w-full truncate text-ui-xs text-foreground-subtle" title={source.fileName}>{source.fileName}</span>
  </>;
  const attachButton = onAttach ? <button type="button" className="inline-flex shrink-0 items-center gap-1 rounded px-1 py-0.5 text-ui-xs text-foreground-subtle outline-none hover:bg-surface-hover hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50" aria-label={`Attach ${source.fileName} to next message`} title={attachDisabledReason ?? `Attach ${source.fileName} to your next message`} disabled={Boolean(attachDisabledReason)} onClick={() => onAttach(source)}><Paperclip className="size-3" />Attach</button> : null;
  const previewPart = preview ? <button type="button" className="min-w-0 rounded-md text-left outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-label={`Preview ${source.fileName}`} onClick={() => onPreview(preview)}>{content}</button>
    : <div className="min-w-0" title={unavailable ? "Preview unavailable" : source.fileName}>{content}</div>;
  return <div className="flex min-w-0 flex-col gap-0.5">{previewPart}{attachButton}</div>;
}
