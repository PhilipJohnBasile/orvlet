// Editable result buffers for Find in files (specs/find-in-files.md). Search and file I/O remain
// Host-owned; this view composes the existing file-editor draft store and compare-and-swap writer.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { IFileService } from "@orvlet/services";
import {
  WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES,
  type ReadWorkspaceTextFileResult,
  type WorkspaceFindFile,
} from "@orvlet/shared";
import { ChevronLeftIcon, FileDiffIcon, SaveIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { DiffViewer } from "@/components/ui/diff-viewer.js";
import { cn } from "@/components/lib/utils.js";
import { applyLineEnding, getFileEditorDraftKey, isDraftDirty, useFileEditorDraftStore } from "@/lib/fileEditor.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { FindInFilesCombinedEditor } from "./FindInFilesCombinedEditor.js";
import type { ExcerptSource } from "./findExcerptProjection.js";

export const FIND_IN_FILES_MULTIBUFFER_MAX_FILES = 100;
export const FIND_IN_FILES_MULTIBUFFER_MAX_BYTES = 64 * 1024 * 1024;

type ReadService = Pick<IFileService, "readWorkspaceTextFile" | "writeWorkspaceTextFile">;
type Format = (id: string, values?: Record<string, string | number>) => string;

interface LoadedBuffer {
  result: WorkspaceFindFile;
  draftKey: string;
  searchHighlightsAvailable: boolean;
}

interface LoadIssue {
  path: string;
  reason: "changed" | "read";
  detail?: string;
}

type ReadOutcome = { file: WorkspaceFindFile; result: ReadWorkspaceTextFileResult };

async function readWithConcurrency(
  files: readonly WorkspaceFindFile[],
  read: (file: WorkspaceFindFile) => Promise<ReadOutcome>,
): Promise<ReadOutcome[]> {
  const results = Array.from({ length: files.length }, (): ReadOutcome | undefined => undefined);
  let next = 0;
  const worker = async () => {
    while (next < files.length) {
      const index = next;
      next += 1;
      try {
        results[index] = await read(files[index]!);
      } catch (error) {
        results[index] = {
          file: files[index]!,
          result: { status: "refused", message: error instanceof Error ? error.message : String(error) },
        };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, files.length) }, worker));
  return results.filter((result): result is ReadOutcome => result !== undefined);
}

export function FindInFilesMultiBuffer({
  fileService,
  workspaceRoot,
  workspaceIdentity,
  files,
  onBack,
}: {
  fileService: ReadService;
  workspaceRoot: string;
  workspaceIdentity?: string;
  files: readonly WorkspaceFindFile[];
  onBack(): void;
}) {
  const { intl } = useOrvletIntl();
  const format = useCallback<Format>((id, values) => intl.formatMessage({ id }, values), [intl]);
  const [batch, setBatch] = useState<{ buffers: LoadedBuffer[]; scope: string; service: ReadService } | null>(null);
  const [issues, setIssues] = useState<LoadIssue[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadingMessage, setLoadingMessage] = useState<string | null>(null);
  const [preview, setPreview] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const saveInFlight = useRef(false);
  const generation = useRef(0);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  const drafts = useFileEditorDraftStore((state) => state.drafts);
  const fileKey = useMemo(() => files.map((file) => `${file.path}\0${file.version.sha256}`).join("\n"), [files]);

  const scope = `${workspaceIdentity?.trim() || workspaceRoot}\0${workspaceRoot}\0${fileKey}`;
  const buffers = batch?.scope === scope && batch.service === fileService ? batch.buffers : [];

  useEffect(() => {
    let cancelled = false;
    generation.current += 1;
    const totalBytes = files.reduce((sum, file) => sum + file.version.size, 0);
    const tooLargeFile = files.find((file) => file.version.size > WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES);
    if (files.length > FIND_IN_FILES_MULTIBUFFER_MAX_FILES || totalBytes > FIND_IN_FILES_MULTIBUFFER_MAX_BYTES || tooLargeFile) {
      setBatch(null);
      setIssues([]);
      setLoading(false);
      setLoadingMessage(
        format("findInFiles.multibuffer.bound", {
          files: FIND_IN_FILES_MULTIBUFFER_MAX_FILES,
          size: Math.round(FIND_IN_FILES_MULTIBUFFER_MAX_BYTES / (1024 * 1024)),
          ...(tooLargeFile ? { path: tooLargeFile.relativePath } : {}),
        }),
      );
      return () => {
        cancelled = true;
      };
    }

    setBatch(null);
    setLoading(true);
    setLoadingMessage(null);
    setMessage(null);
    setIssues([]);
    void readWithConcurrency(files, (file) =>
      fileService.readWorkspaceTextFile({ workspaceRoot, path: file.path }).then((result) => ({ file, result })),
    )
      .then((readResults) => {
        if (cancelled) return;
        const loaded: LoadedBuffer[] = [];
        const skipped: LoadIssue[] = [];
        for (const { file, result } of readResults) {
          if (result.status !== "ok") {
            skipped.push({ path: file.relativePath, reason: "read", detail: result.message });
            continue;
          }
          if (result.version.sha256 !== file.version.sha256) {
            skipped.push({ path: file.relativePath, reason: "changed" });
            continue;
          }
          const draftKey = getFileEditorDraftKey({ workspacePath: workspaceRoot, workspaceIdentity, path: file.path });
          const existing = useFileEditorDraftStore.getState().drafts[draftKey];
          if (existing && isDraftDirty(existing) && existing.version.sha256 !== file.version.sha256) {
            skipped.push({ path: file.relativePath, reason: "changed" });
            continue;
          }
          const draft = useFileEditorDraftStore.getState().load(draftKey, result.content, result.version, false);
          loaded.push({
            result: file,
            draftKey,
            // Match offsets describe the base text. A pre-existing draft may have shifted them, so
            // show the mapped search highlights only when the buffer still equals its base.
            searchHighlightsAvailable: draft.text === draft.baseText,
          });
        }
        setBatch({ buffers: loaded, scope, service: fileService });
        setIssues(skipped);
        setLoadingMessage(
          skipped.length
            ? format("findInFiles.multibuffer.partial", { count: loaded.length, skipped: skipped.length })
            : format("findInFiles.multibuffer.loaded", { count: loaded.length }),
        );
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setLoadingMessage(format("findInFiles.multibuffer.error", { message: error instanceof Error ? error.message : String(error) }));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
      generation.current += 1;
    };
  }, [fileKey, files, fileService, format, scope, workspaceIdentity, workspaceRoot]);

  const sources = useMemo<ExcerptSource[]>(() => buffers.flatMap((buffer) => {
    const draft = drafts[buffer.draftKey];
    return draft ? [{ key: buffer.draftKey, path: buffer.result.relativePath, text: draft.text, matches: buffer.result.matches,
      useSearchPositions: buffer.searchHighlightsAvailable && draft.text === draft.baseText && draft.version.sha256 === buffer.result.version.sha256 }] : [];
  }), [buffers, drafts]);
  const dirtyBuffers = buffers.filter((buffer) => isDraftDirty(drafts[buffer.draftKey]));
  const sourceKey = buffers.map((buffer) => `${buffer.draftKey}\0${buffer.result.version.sha256}`).join("\n");

  const saveAll = async () => {
    if (saveInFlight.current) return;
    const owner = useFileEditorDraftStore.getState();
    const snapshots = buffers.flatMap((buffer) => {
      const draft = owner.drafts[buffer.draftKey];
      return draft && isDraftDirty(draft) ? [{ buffer, draft }] : [];
    });
    if (!snapshots.length) return;
    const saveGeneration = generation.current;
    saveInFlight.current = true;
    setSaving(true);
    setMessage(null);
    const outcomes: string[] = [];
    let saved = 0;
    try {
      for (const { buffer, draft: snapshot } of snapshots) {
        try {
          const outcome = await fileService.writeWorkspaceTextFile({ workspaceRoot, path: buffer.result.path,
            content: applyLineEnding(snapshot.text, snapshot.lineEnding), expectedSha256: snapshot.version.sha256 });
          if (outcome.status === "saved") {
            const current = useFileEditorDraftStore.getState().drafts[buffer.draftKey];
            if (current?.version.sha256 === snapshot.version.sha256 && current.baseText === snapshot.baseText) {
              useFileEditorDraftStore.getState().markSaved(buffer.draftKey, snapshot.text, outcome.version);
            }
            saved += 1;
            outcomes.push(format("findInFiles.multibuffer.saved", { path: buffer.result.relativePath }));
          } else if (outcome.status === "conflict") {
            outcomes.push(format("findInFiles.multibuffer.conflict", { path: buffer.result.relativePath }));
          } else {
            outcomes.push(format("findInFiles.multibuffer.refused", { path: buffer.result.relativePath, reason: outcome.message }));
          }
        } catch (error) {
          outcomes.push(format("findInFiles.multibuffer.refused", { path: buffer.result.relativePath, reason: error instanceof Error ? error.message : String(error) }));
        }
      }
      if (generation.current === saveGeneration) setMessage(`${format("findInFiles.multibuffer.saveSummary", { saved, total: snapshots.length })} ${outcomes.join(" ")}`);
    } finally {
      saveInFlight.current = false;
      if (mounted.current) setSaving(false);
    }
  };

  return (
    <section className="flex h-full min-h-0 flex-col bg-background" data-testid="find-in-files-multibuffer">
      <header className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-2 py-1.5">
        <Button type="button" size="sm" variant="ghost" data-testid="find-in-files-multibuffer-back" onClick={onBack}>
          <ChevronLeftIcon className="size-3.5" />{format("findInFiles.multibuffer.back")}
        </Button>
        <div className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle" data-testid="find-in-files-multibuffer-count">
          {format("findInFiles.multibuffer.count", { count: buffers.length })}
        </div>
        <Button type="button" size="sm" variant={preview ? "secondary" : "outline"} disabled={!buffers.length} aria-pressed={preview}
          data-testid="find-in-files-multibuffer-preview" onClick={() => setPreview((value) => !value)}>
          <FileDiffIcon className="size-3.5" />{format(preview ? "findInFiles.multibuffer.edit" : "findInFiles.multibuffer.preview")}
        </Button>
        <Button type="button" size="sm" disabled={!dirtyBuffers.length || saving} data-testid="find-in-files-multibuffer-save" onClick={() => void saveAll()}>
          <SaveIcon className="size-3.5" />{format("findInFiles.multibuffer.saveAll")}
        </Button>
      </header>
      {loadingMessage ? <p className={cn("shrink-0 border-b border-border px-3 py-1.5 text-ui-sm", issues.length ? "text-foreground" : "text-foreground-subtle")}
        role="status" data-testid="find-in-files-multibuffer-status">{loadingMessage}</p> : null}
      {loading ? <p className="px-3 py-2 text-ui-sm text-foreground-subtle">{format("findInFiles.multibuffer.loading")}</p> : null}
      {message ? <p className="shrink-0 border-b border-border px-3 py-1.5 text-ui-sm text-foreground" role="status" data-testid="find-in-files-multibuffer-save-status">{message}</p> : null}
      {issues.length ? <ul className="max-h-24 shrink-0 overflow-auto border-b border-border px-3 py-1 text-ui-xs text-foreground-subtle" aria-label={format("findInFiles.multibuffer.skipped")}>
        {issues.map((issue) => <li key={`${issue.path}:${issue.reason}`} data-find-buffer-skipped={issue.path}>
          {issue.path}: {issue.reason === "changed" ? format("findInFiles.multibuffer.changed") : issue.detail ?? format("findInFiles.multibuffer.readFailed")}
        </li>)}
      </ul> : null}
      {buffers.length ? <>
        {buffers.filter((buffer) => buffer.result.truncated).map((buffer) => <p key={buffer.draftKey} className="shrink-0 border-b border-border px-3 py-1 text-ui-xs text-foreground-subtle"
          role="status" data-testid="find-in-files-multibuffer-truncated">{buffer.result.relativePath}: {format("findInFiles.multibuffer.listedMatches", { listed: buffer.result.matches.length, total: buffer.result.total })}</p>)}
        <div className={cn("min-h-0 flex-1", preview && "hidden")} data-testid="find-in-files-multibuffer-editor" aria-hidden={preview}>
          <FindInFilesCombinedEditor sources={sources} sourceKey={sourceKey} fullDraftLabel={format("findInFiles.multibuffer.fullDraft")}
            onReset={() => setMessage(format("findInFiles.multibuffer.ownerChanged"))}
            onRefused={() => setMessage(format("findInFiles.multibuffer.editRefused"))} onSave={() => void saveAll()} />
        </div>
        {preview ? <div className="min-h-0 flex-1 overflow-auto p-2" data-testid="find-in-files-multibuffer-diff">
          {dirtyBuffers.length ? dirtyBuffers.map((buffer) => <section key={buffer.draftKey} data-find-diff-path={buffer.result.relativePath} className="mb-3">
            <h3 className="px-2 py-1 text-ui-sm text-foreground">{buffer.result.relativePath}</h3>
            <DiffViewer oldFile={{ name: buffer.result.relativePath, contents: drafts[buffer.draftKey]!.baseText }}
              newFile={{ name: buffer.result.relativePath, contents: drafts[buffer.draftKey]!.text }} fontSizePx={12} />
          </section>) : <p className="px-2 py-3 text-ui-sm text-foreground-subtle">{format("findInFiles.multibuffer.noChanges")}</p>}
        </div> : null}
      </> : !loading ? <p className="px-3 py-2 text-ui-sm text-foreground-subtle" data-testid="find-in-files-multibuffer-empty">{format("findInFiles.multibuffer.empty")}</p> : null}
    </section>
  );
}
