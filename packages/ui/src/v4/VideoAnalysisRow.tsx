import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TimelineMarkerRow } from "@orvlet/shared/orvlet-protocol-v4";
import type { ConversationRowRenderContext } from "./conversationRowContext.js";

export function VideoAnalysisRow({ row, context }: { row: TimelineMarkerRow; context: ConversationRowRenderContext }) {
  const marker = row.marker;
  const [open, setOpen] = useState(false);
  const [report, setReport] = useState<string>();
  const [error, setError] = useState<string>();
  const platform = usePlatform();
  const [saving, setSaving] = useState(false);
  const reportUri = marker.type === "videoAnalysis" ? marker.reportUri : undefined;
  useEffect(() => {
    setReport(undefined); setError(undefined);
    if (!open || !reportUri || !context.sessionId || !context.readAttachment) return;
    const controller = new AbortController();
    void context.readAttachment({ sessionId: context.sessionId, ref: reportUri, mediaType: "text/markdown", signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) {
          if (!("bytes" in result)) throw new Error("The video report is not available as text.");
          setReport(new TextDecoder().decode(result.bytes));
        }
      }).catch(() => { if (!controller.signal.aborted) setError("The report could not be opened. Close and reopen it to try again."); });
    return () => controller.abort();
  }, [open, reportUri, context.sessionId, context.readAttachment, context.workspacePath, context.workspaceIdentity, context.workspaceRemoteSessionId, context.logEpoch]);
  if (marker.type !== "videoAnalysis") return null;
  const time = (seconds: number) => `${Math.floor(seconds / 60)}:${Math.floor(seconds % 60).toString().padStart(2, "0")}`;
  const running = marker.status === "running";
  const save = async () => {
    if (!report || !platform.saveFile || saving) return;
    setSaving(true);
    try {
      const result = await platform.saveFile({ data: new TextEncoder().encode(report).buffer as ArrayBuffer, suggestedName: "video-transcript-and-visuals.md" });
      if (!result.canceled && !result.success) setError("The report could not be saved. Try again.");
    } catch { setError("The report could not be saved. Try again."); }
    finally { setSaving(false); }
  };
  return <div data-video-analysis={marker.status} className="my-3 min-w-0 text-ui-sm text-[var(--color-foreground-subtle)]">
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className={running ? "animate-pulse" : undefined}>{running ? "Analyzing video" : marker.status === "complete" ? "Video analyzed" : marker.status === "error" ? "Video analysis unavailable" : "Video partly analyzed"}</span>
      <span>{time(marker.processedSeconds)} / {time(marker.totalSeconds)}</span>
      {reportUri && <Button variant="ghost" size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? "Hide transcript & visuals" : "Transcript & visuals"}</Button>}
    </div>
    <p className="mt-1 text-ui-xs" title={marker.filename}>{marker.detail}</p>
    {open && <div className="mt-2 max-h-96 overflow-auto rounded-lg border border-[var(--color-border)] p-3">
      {report && platform.saveFile && <Button variant="ghost" size="sm" disabled={saving} onClick={() => void save()}>Save transcript & visuals…</Button>}
      {error ? <p role="alert">{error}</p> : report ? <pre className="whitespace-pre-wrap break-words font-sans text-ui-sm">{report}</pre> : <span>Opening report…</span>}
    </div>}
  </div>;
}
