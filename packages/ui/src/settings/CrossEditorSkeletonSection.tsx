/** Row 1611 part of the cross-editor import report (specs/cross-editor-executable-translation.md):
 * what happens to each executable piece, and the optional generated Orvlet extension skeleton.
 * Generating only shows new source for review; saving happens only through the user's own
 * Save dialog, and nothing is enabled, installed or run here. */
import { useCallback, useState } from "react";
import { Copy, FileCode2, Save } from "lucide-react";
import type { ExecutableDisposition, ExecutableTranslationPlan } from "@orvlet/shared/cross-editor-executable";
import type { SkeletonResult } from "@orvlet/shared/cross-editor-skeleton";
import type { IPlatformService } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";

export interface SkeletonSaveOutcome {
  ok: boolean;
  canceled?: boolean;
  path?: string;
  message?: string;
}

const DISPOSITION_LABELS: Record<ExecutableDisposition, string> = {
  "bridge-existing-owner": "Use an existing Orvlet owner",
  "generate-orvlet-skeleton": "Orvlet extension skeleton",
  "blocked-owner-decision": "Not run",
  "not-executable": "Declarative (above)",
};

export function CrossEditorSkeletonSection({
  plan,
  skeleton,
  onSave,
  onCopy,
}: {
  plan: ExecutableTranslationPlan;
  skeleton: SkeletonResult;
  onSave?: (fileName: string, source: string) => Promise<SkeletonSaveOutcome>;
  onCopy?: (source: string) => Promise<void>;
}) {
  const [shown, setShown] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const executable = plan.entries.filter((entry) => entry.disposition !== "not-executable");
  if (executable.length === 0) return null;

  const save = async () => {
    if (!skeleton.ok || !onSave) return;
    setBusy(true);
    try {
      const outcome = await onSave(skeleton.skeleton.fileName, skeleton.skeleton.source);
      setStatus(
        outcome.canceled
          ? "Not saved."
          : outcome.ok
            ? `Saved to ${outcome.path ?? skeleton.skeleton.fileName}. It runs only under the Orvlet extension rules.`
            : `Not saved: ${outcome.message ?? "unknown error"}`,
      );
    } finally {
      setBusy(false);
    }
  };

  const copy = async () => {
    if (!skeleton.ok || !onCopy) return;
    try {
      await onCopy(skeleton.skeleton.source);
      setStatus("Copied the skeleton source.");
    } catch (copyError) {
      setStatus(`Not copied: ${copyError instanceof Error ? copyError.message : String(copyError)}`);
    }
  };

  return (
    <div className="flex flex-col gap-1.5" data-testid="cross-editor-executable-plan">
      <h3 className="text-ui-base font-semibold text-foreground">Code and commands</h3>
      <p className="text-ui-sm text-foreground-subtle">
        Nothing in this manifest runs from here. Each executable piece is handled by an existing Orvlet
        owner, can become a new Orvlet extension skeleton you write yourself, or is not run by this import.
        A VS Code extension&apos;s own package (.vsix or Open VSX) can instead be installed and run in
        Orvlet&apos;s OS sandbox under Settings → Extensions → VS Code extensions (sandboxed).
      </p>
      <ul className="flex flex-col gap-1">
        {executable.map((entry, index) => (
          <li
            key={`${entry.kind}:${index}`}
            className="rounded-md border border-border bg-card px-2 py-1.5"
            data-testid="cross-editor-executable-entry"
            data-disposition={entry.disposition}
          >
            <span className="block text-ui-sm font-medium text-foreground">
              {entry.kind} <span className="text-foreground-subtle">· {DISPOSITION_LABELS[entry.disposition]}</span>
            </span>
            <span className="block text-ui-sm text-foreground-subtle">{entry.detail}</span>
            {entry.owner ? (
              <span className="block text-ui-sm text-foreground-subtle">Owner: {entry.owner}</span>
            ) : null}
          </li>
        ))}
      </ul>
      {skeleton.ok ? (
        <div className="flex flex-col gap-1.5" data-testid="cross-editor-skeleton">
          <p className="text-ui-sm text-foreground-subtle">
            Skeleton {skeleton.skeleton.fileName}:{" "}
            {skeleton.skeleton.commands.map((command) => `/${command.name} ← ${command.from}`).join(", ")}
            . It contains none of the extension&apos;s code; every command fails with “Not implemented”
            until you write its handler. Saved in a project&apos;s .orvlet/extensions folder it stays off
            until you enable it in Settings → Extensions; saved in ~/.orvlet/extensions it loads like any
            user extension.
          </p>
          {skeleton.skeleton.skipped.map((entry) => (
            <p key={entry.from} className="text-ui-sm text-foreground-subtle">
              Not generated — {entry.from}: {entry.reason}
            </p>
          ))}
          {skeleton.skeleton.notes.map((note) => (
            <p key={note} className="text-ui-sm text-foreground-subtle">
              {note}
            </p>
          ))}
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={() => setShown((value) => !value)}
              data-testid="cross-editor-skeleton-preview"
            >
              <FileCode2 className="size-4" />
              {shown ? "Hide skeleton source" : "Review skeleton source"}
            </Button>
            {shown && onSave ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={busy}
                onClick={() => void save()}
                data-testid="cross-editor-skeleton-save"
              >
                <Save className="size-4" />
                Save as…
              </Button>
            ) : null}
            {shown && onCopy ? (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => void copy()}
                data-testid="cross-editor-skeleton-copy"
              >
                <Copy className="size-4" />
                Copy
              </Button>
            ) : null}
          </div>
          {shown ? (
            <pre
              className="max-h-80 overflow-auto rounded-md border border-border bg-background p-2 font-mono text-ui-xs text-foreground"
              data-testid="cross-editor-skeleton-source"
            >
              {skeleton.skeleton.source}
            </pre>
          ) : null}
          {status ? (
            <p className="text-ui-sm text-foreground-subtle" data-testid="cross-editor-skeleton-status">
              {status}
            </p>
          ) : null}
        </div>
      ) : (
        <p className="text-ui-sm text-foreground-subtle" data-testid="cross-editor-skeleton-none">
          No Orvlet extension skeleton: {skeleton.error}
        </p>
      )}
    </div>
  );
}

/** Save (through the platform Save dialog) and copy actions for a generated skeleton. */
export function useSkeletonFileActions(platform: Pick<IPlatformService, "saveFile" | "writeClipboardText">) {
  const onSaveSkeleton = useCallback(
    async (fileName: string, source: string): Promise<SkeletonSaveOutcome> => {
      if (!platform.saveFile) return { ok: false, message: "Saving files is not available here." };
      const bytes = new TextEncoder().encode(source);
      const result = await platform.saveFile({
        data: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
        suggestedName: fileName,
      });
      if (result.canceled) return { ok: false, canceled: true };
      if (!result.success) return { ok: false, message: result.error ?? "The file was not saved." };
      return { ok: true, ...(result.path ? { path: result.path } : {}) };
    },
    [platform],
  );
  const onCopySkeleton = useCallback(
    async (source: string) => {
      if (!platform.writeClipboardText) throw new Error("The clipboard is not available here.");
      await platform.writeClipboardText(source);
    },
    [platform],
  );
  return { onSaveSkeleton, onCopySkeleton };
}
