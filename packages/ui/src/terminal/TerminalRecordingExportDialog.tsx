/**
 * The export sheet of a stopped terminal recording (specs/terminal-workbench.md, "Recording"):
 * GIF, animated WebP or asciicast, saved through the save dialog. The recording is discarded
 * after export or on Discard.
 */
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import {
  terminalRecorder,
  useTerminalRecorderVersion,
  type StoppedRecording,
} from "@/terminal/terminalRecorder.js";
import { exportRecording, type RecordingExportFormat } from "@/terminal/terminalRecordingExport.js";
import { mergeTerminalTheme } from "@/terminal/terminalTheme.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const FORMATS: { value: RecordingExportFormat; label: string; detail: string }[] = [
  { value: "gif", label: "GIF", detail: "Plays everywhere." },
  { value: "webp", label: "WebP", detail: "Smaller animated image." },
  { value: "cast", label: "asciicast", detail: "Text recording for asciinema players." },
];

const REASONS: Record<string, string> = {
  duration: "The recording stopped after 10 minutes.",
  size: "The recording stopped after 8 MiB of output.",
  closed: "The recording stopped because its terminal closed.",
};

function saveFileErrorMessage(code: string | undefined): string {
  switch (code) {
    case "file_too_large":
      return "This recording is too large to save. Try a shorter recording.";
    case "invalid_file_payload":
      return "The recording could not be prepared for saving. Try exporting again.";
    default:
      return "The recording could not be saved. Check the save location and try again.";
  }
}

function stamp(time: number): string {
  const date = new Date(time);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}-${pad(date.getHours())}${pad(date.getMinutes())}`;
}

export function TerminalRecordingExportDialog({ stopped }: { stopped: StoppedRecording }) {
  const platform = useOptionalPlatform();
  useTerminalRecorderVersion();
  const exporting = terminalRecorder.isExporting(stopped);
  const [format, setFormat] = useState<RecordingExportFormat>("gif");
  const [fps, setFps] = useState(10);
  const [progress, setProgress] = useState<string | null>(null);
  const cancelled = useRef(false);
  useEffect(
    () => () => {
      cancelled.current = true;
    },
    [],
  );
  const durationSeconds = Math.round((stopped.recording.events.at(-1)?.t ?? 0) / 1000);

  const close = () => {
    cancelled.current = true;
    terminalRecorder.dismissStopped(stopped);
  };

  const save = async () => {
    const admission = terminalRecorder.beginExport(stopped);
    if (!admission) return;
    cancelled.current = false;
    setProgress("Preparing…");
    let saveAdmitted = false;
    try {
      const result = await exportRecording({
        recording: stopped.recording,
        format,
        fps,
        theme: mergeTerminalTheme(undefined),
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
        fontSize: 14,
        shell: stopped.shell,
        onProgress: (done, total) => {
          if (!cancelled.current) setProgress(`Drawing frame ${done} of ${total}…`);
        },
        shouldContinue: () => !cancelled.current,
      });
      if (cancelled.current) return;
      const name = `terminal-recording-${stamp(stopped.recording.startedAt)}.${result.extension}`;
      const data = result.bytes.buffer.slice(
        result.bytes.byteOffset,
        result.bytes.byteOffset + result.bytes.byteLength,
      ) as ArrayBuffer;
      if (platform?.saveFile) {
        setProgress("Choose a save location…");
        saveAdmitted = true;
        const saved = await platform.saveFile({ data, suggestedName: name });
        if (cancelled.current && !terminalRecorder.isStoppedPending(stopped)) return;
        if (saved.canceled) {
          if (!cancelled.current) setProgress(null);
          return;
        }
        if (!saved.success) throw new Error(saveFileErrorMessage(saved.error));
        toast(`Saved to ${saved.path}`);
      } else {
        const url = URL.createObjectURL(new Blob([data], { type: result.mimeType }));
        const link = document.createElement("a");
        link.href = url;
        link.download = name;
        link.click();
        URL.revokeObjectURL(url);
      }
      terminalRecorder.dismissStopped(stopped);
    } catch (error) {
      if (cancelled.current && (!saveAdmitted || !terminalRecorder.isStoppedPending(stopped)))
        return;
      logger.warn("[TerminalRecorder] export failed", error);
      if (!cancelled.current) setProgress(null);
      toast(error instanceof Error ? error.message : String(error));
    } finally {
      terminalRecorder.endExport(stopped, admission);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && close()}>
      <DialogContent className="max-w-md" data-testid="terminal-recording-export">
        <DialogHeader>
          <DialogTitle>Export recording</DialogTitle>
          <DialogDescription>
            {stopped.label} · {durationSeconds} s · {stopped.recording.cols} ×{" "}
            {stopped.recording.rows}
          </DialogDescription>
        </DialogHeader>
        {stopped.recording.stoppedReason && REASONS[stopped.recording.stoppedReason] ? (
          <p className="text-ui-sm text-foreground-subtle">
            {REASONS[stopped.recording.stoppedReason]}
          </p>
        ) : null}
        <div className="flex flex-col gap-2" role="radiogroup" aria-label="Format">
          {FORMATS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={format === option.value}
              className={cn(
                "flex items-baseline gap-2 rounded-md border px-2 py-1.5 text-left",
                format === option.value
                  ? "border-primary bg-primary/10"
                  : "border-border hover:bg-hover",
              )}
              onClick={() => setFormat(option.value)}
            >
              <span className="text-ui-base font-medium text-foreground">{option.label}</span>
              <span className="text-ui-sm text-foreground-subtle">{option.detail}</span>
            </button>
          ))}
        </div>
        {format !== "cast" ? (
          <label className="flex items-center gap-2 text-ui-base text-foreground">
            Frames per second
            <Select value={String(fps)} onValueChange={(nextValue) => setFps(Number(nextValue))}>
<SelectTrigger size="sm" className="h-7">
<SelectValue />
</SelectTrigger>
<SelectContent>
              {[5, 10, 15].map((value) => (
                <SelectItem value={String(value)} key={value}>
                  {value}
                </SelectItem>
              ))}
            </SelectContent>
</Select>
          </label>
        ) : null}
        <p className="text-ui-sm text-foreground-subtle">
          Pauses longer than 2 seconds are shortened. The recording contains everything the terminal
          showed, including anything secret.
        </p>
        {progress || exporting ? (
          <p role="status" aria-live="polite" className="text-ui-sm text-foreground">
            {progress ?? "Saving recording…"}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={close}>
            Discard
          </Button>
          <Button
            type="button"
            onClick={() => void save()}
            disabled={progress !== null || exporting}
          >
            Save…
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
