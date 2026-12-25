// Conflict view for one conflicted file in the Git pane (specs/merge-conflicts.md): each hunk with
// its current, base and incoming text and Accept actions, manual editing, and Mark as resolved after
// a confirmation. The Host re-reads and fingerprints the file for every write.
import { useCallback, useState, type ReactNode } from "react";
import type { GitConflictChoice, GitConflictHunk, GitConflictMutationResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { useGitConflictFile } from "@/GitPane/useGitConflicts.js";
import { useConflictSyntax, type ConflictSyntaxState } from "@/GitPane/useConflictSyntax.js";
import { previewResolution, type ConflictCandidate, type HunkSyntaxAnalysis } from "@/GitPane/conflictSyntax.js";

const CANDIDATE_LABELS: Record<ConflictCandidate, string> = {
  ours: "Accept current",
  theirs: "Accept incoming",
  both: "Accept both",
};

function ConflictSyntaxSummary({
  analysis,
  state,
  onPreview,
  previewing,
}: {
  analysis: HunkSyntaxAnalysis | undefined;
  state: ConflictSyntaxState;
  onPreview: (candidate: ConflictCandidate) => void;
  previewing: ConflictCandidate | null;
}) {
  if (state.status === "unsupported") return state.reason ? <div className="text-ui-sm text-foreground-subtlest">{state.reason}</div> : null;
  if (state.status === "analyzing") return <div className="text-ui-sm text-foreground-subtlest">Analyzing syntax…</div>;
  if (state.status === "failed") return <div className="text-ui-sm text-foreground-subtlest">Syntax analysis unavailable: {state.message}</div>;
  if (!analysis) return null;
  return (
    <div className="flex flex-col gap-1 rounded-md bg-surface px-2 py-1 text-ui-sm" data-testid="git-conflict-syntax" data-syntax-kind={analysis.kind}>
      <span className="text-foreground">{analysis.summary}</span>
      <div className="flex flex-wrap items-center gap-2">
        {analysis.candidates.map((candidate) => (
          <Button
            key={candidate.candidate}
            size="sm"
            variant={previewing === candidate.candidate ? "secondary" : "ghost"}
            aria-pressed={previewing === candidate.candidate}
            data-syntax-candidate={candidate.candidate}
            data-syntax-errors={candidate.addedErrors}
            onClick={() => onPreview(candidate.candidate)}
          >
            Preview {CANDIDATE_LABELS[candidate.candidate].toLowerCase()}:{" "}
            {candidate.addedErrors === 0
              ? "parses"
              : `${candidate.addedErrors} syntax error${candidate.addedErrors === 1 ? "" : "s"}${candidate.firstErrorLine ? ` (line ${candidate.firstErrorLine})` : ""}`}
          </Button>
        ))}
      </div>
    </div>
  );
}

export interface GitPaneConflictViewProps {
  workspacePath: string;
  workspaceIdentity?: string;
  path: string;
  displayName: string;
  revision: number;
  codeFontSizePx: number;
  onChanged: () => void;
}

function ConflictSide({
  title,
  label,
  lines,
  tone,
  codeFontSizePx,
}: {
  title: string;
  label: string | null;
  lines: readonly string[] | null;
  tone: "current" | "base" | "incoming";
  codeFontSizePx: number;
}) {
  return (
    <div
      className={cn(
        "min-w-0 border-l-2 bg-surface",
        tone === "current" ? "border-diff-removed" : tone === "incoming" ? "border-diff-added" : "border-border",
      )}
      data-conflict-side={tone}
    >
      <div className="flex min-w-0 items-center gap-2 px-2 py-1 text-ui-sm text-foreground-subtle">
        <span className="font-medium text-foreground">{title}</span>
        {label ? <span className="truncate">{label}</span> : null}
      </div>
      {lines === null ? (
        <div className="px-2 pb-2 text-ui-sm text-foreground-subtlest">Base unavailable</div>
      ) : (
        <pre
          className="overflow-x-auto px-2 pb-2 font-mono whitespace-pre text-foreground"
          style={{ fontSize: `${codeFontSizePx}px` }}
        >
          {lines.length === 0 ? <span className="text-foreground-subtlest">(empty)</span> : lines.join("\n")}
        </pre>
      )}
    </div>
  );
}

function ConflictHunkCard({
  hunk,
  count,
  rebase,
  busy,
  codeFontSizePx,
  onChoose,
  syntax,
  preview,
}: {
  hunk: GitConflictHunk;
  count: number;
  rebase: boolean;
  busy: boolean;
  codeFontSizePx: number;
  onChoose: (choice: GitConflictChoice) => void;
  syntax: ReactNode;
  preview: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-1 rounded-md border border-border p-2" data-testid="git-conflict-hunk">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-sm text-foreground-subtle">
          Conflict {hunk.index + 1} of {count} · line {hunk.startLine}
        </span>
        <div className="flex flex-wrap items-center gap-1">
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onChoose("ours")} data-testid="git-conflict-accept-ours">
            Accept current
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onChoose("theirs")} data-testid="git-conflict-accept-theirs">
            Accept incoming
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => onChoose("both")} data-testid="git-conflict-accept-both">
            Accept both
          </Button>
        </div>
      </div>
      <ConflictSide
        title={rebase ? "Current (branch being rebased onto)" : "Current"}
        label={hunk.oursLabel || null}
        lines={hunk.ours}
        tone="current"
        codeFontSizePx={codeFontSizePx}
      />
      <ConflictSide title="Base" label={hunk.baseLabel} lines={hunk.base} tone="base" codeFontSizePx={codeFontSizePx} />
      <ConflictSide
        title={rebase ? "Incoming (commit being replayed)" : "Incoming"}
        label={hunk.theirsLabel || null}
        lines={hunk.theirs}
        tone="incoming"
        codeFontSizePx={codeFontSizePx}
      />
      {syntax}
      {preview}
    </div>
  );
}

const NO_HUNKS: GitConflictHunk[] = [];

function ResolutionPreview({
  content,
  hunks,
  index,
  candidate,
  codeFontSizePx,
}: {
  content: string;
  hunks: readonly GitConflictHunk[];
  index: number;
  candidate: ConflictCandidate;
  codeFontSizePx: number;
}) {
  const preview = previewResolution(content, hunks, index, candidate);
  if (!preview) return null;
  return (
    <div className="min-w-0 border-l-2 border-brand bg-surface" data-testid="git-conflict-resolution-preview">
      <div className="px-2 py-1 text-ui-sm text-foreground-subtle">
        Result of {CANDIDATE_LABELS[candidate].toLowerCase()} (not written until you choose it)
      </div>
      <pre className="overflow-x-auto px-2 pb-2 font-mono whitespace-pre" style={{ fontSize: `${codeFontSizePx}px` }}>
        {preview.lines.map((line, at) => (
          <div
            key={at}
            className={at >= preview.resolvedFrom && at <= preview.resolvedTo ? "text-foreground" : "text-foreground-subtlest"}
          >
            <span className="mr-2 inline-block w-8 text-right text-foreground-subtlest">{preview.startLine + at}</span>
            {line}
          </div>
        ))}
      </pre>
    </div>
  );
}

function describeFailure(result: Exclude<GitConflictMutationResult, { status: "ok" }>): string {
  return result.message;
}

export function GitPaneConflictView({
  workspacePath,
  workspaceIdentity,
  path,
  displayName,
  revision,
  codeFontSizePx,
  onChanged,
}: GitPaneConflictViewProps) {
  const { gitService } = useServices();
  const requestConfirmation = useConfirmDialog();
  const { load, reload } = useGitConflictFile({
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    path,
    revision,
  });
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  const [previewing, setPreviewing] = useState<{ index: number; candidate: ConflictCandidate } | null>(null);
  const loadedFile = load.status === "ready" ? load.file : null;
  const syntax = useConflictSyntax(
    path,
    loadedFile && loadedFile.kind === "text" && !loadedFile.malformed ? (loadedFile.content ?? null) : null,
    loadedFile?.hunks ?? NO_HUNKS,
  );
  const scope = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), path };

  const finish = useCallback(
    (result: GitConflictMutationResult, success?: string) => {
      if (result.status === "ok") {
        if (success) toast(success);
      } else {
        toast(`${displayName}: ${describeFailure(result)}`, { variant: "warning", dedupeKey: `git-conflict:${path}` });
      }
      logger.info("[GitPaneConflictView] conflict action", { status: result.status });
      reload();
      onChanged();
    },
    [displayName, onChanged, path, reload],
  );

  if (load.status === "loading") {
    return <div className="px-4 py-3 text-ui-base text-foreground-subtle">Loading conflicts…</div>;
  }
  if (load.status === "error") {
    return <div className="px-4 py-3 text-ui-base text-foreground-subtle">{load.message}</div>;
  }
  const file = load.file;
  const rebase = file.operation === "rebase";

  const run = async (action: () => Promise<GitConflictMutationResult>, success?: string) => {
    setBusy(true);
    try {
      finish(await action(), success);
    } catch (error) {
      finish({ status: "failed", message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  };

  const choose = (index: number, choice: GitConflictChoice) =>
    void run(() =>
      gitService.resolveConflictHunks({ ...scope, expectedFingerprint: file.fingerprint ?? "", choices: [{ index, choice }] }),
    );

  const save = () => {
    if (draft === null) return;
    void run(
      () => gitService.saveConflictFile({ ...scope, expectedFingerprint: file.fingerprint ?? "", content: draft }),
      `Saved ${displayName}.`,
    ).then(() => setDraft(null));
  };

  const markResolved = async () => {
    const confirmed = await requestConfirmation({
      title: `Mark ${displayName} as resolved?`,
      description: file.hasMarkers
        ? "The file still contains conflict markers. Orvlet stages the file as it is (git add). It does not commit or continue the operation."
        : "Orvlet stages the file (git add). It does not commit or continue the operation.",
      confirmLabel: file.hasMarkers ? "Stage with markers" : "Mark as resolved",
      ...(file.hasMarkers ? { confirmVariant: "destructive" as const } : {}),
      testId: "git-conflict-mark-resolved-confirm",
    });
    if (!confirmed) return;
    await run(
      () => gitService.markConflictResolved({ ...scope, confirmed: true, ...(file.hasMarkers ? { allowMarkers: true } : {}) }),
      `Marked ${displayName} as resolved.`,
    );
  };

  const unavailable =
    file.kind === "binary"
      ? "This is a binary file. Choose a side in a terminal (git checkout --ours or --theirs), then mark it resolved."
      : file.kind === "too-large"
        ? "This file is too large for the conflict view. Edit it in an editor, then mark it resolved."
        : file.kind === "missing"
          ? "One side deleted this file. Restore or delete it in a terminal or editor, then mark it resolved."
          : file.malformed
            ? `The conflict markers are malformed (${file.malformedReason ?? "unknown"}). Edit the file manually.`
            : null;

  return (
    <div className="flex w-full min-w-0 flex-col gap-2 bg-background px-3 py-2" data-testid="git-conflict-view">
      {unavailable ? <div className="text-ui-sm text-foreground-subtle">{unavailable}</div> : null}
      {draft === null && !file.malformed
        ? file.hunks.map((hunk) => (
            <ConflictHunkCard
              key={`${hunk.index}:${hunk.startLine}`}
              hunk={hunk}
              count={file.hunks.length}
              rebase={rebase}
              busy={busy}
              codeFontSizePx={codeFontSizePx}
              onChoose={(choice) => choose(hunk.index, choice)}
              syntax={
                <ConflictSyntaxSummary
                  state={syntax}
                  analysis={syntax.status === "ready" ? syntax.hunks.find((entry) => entry.index === hunk.index) : undefined}
                  previewing={previewing?.index === hunk.index ? previewing.candidate : null}
                  onPreview={(candidate) =>
                    setPreviewing((current) =>
                      current?.index === hunk.index && current.candidate === candidate ? null : { index: hunk.index, candidate },
                    )
                  }
                />
              }
              preview={
                previewing?.index === hunk.index && file.content ? (
                  <ResolutionPreview
                    content={file.content}
                    hunks={file.hunks}
                    index={hunk.index}
                    candidate={previewing.candidate}
                    codeFontSizePx={codeFontSizePx}
                  />
                ) : null
              }
            />
          ))
        : null}
      {file.kind === "text" && file.hunks.length === 0 && !file.malformed && draft === null ? (
        <div className="text-ui-sm text-foreground-subtle">
          No conflict markers remain. Review the file, then mark it resolved.
        </div>
      ) : null}
      {draft !== null ? (
        <Textarea
          aria-label={`Edit ${displayName}`}
          className="max-h-[60vh] min-h-40 overflow-auto font-mono"
          style={{ fontSize: `${codeFontSizePx}px` }}
          value={draft}
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          data-testid="git-conflict-editor"
        />
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {file.kind === "text" && draft === null ? (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(file.content ?? "")} data-testid="git-conflict-edit">
            Edit manually
          </Button>
        ) : null}
        {draft !== null ? (
          <>
            <Button size="sm" disabled={busy} onClick={save} data-testid="git-conflict-save">
              Save
            </Button>
            <Button size="sm" variant="ghost" disabled={busy} onClick={() => setDraft(null)}>
              Cancel
            </Button>
          </>
        ) : null}
        <Button
          size="sm"
          variant="secondary"
          disabled={busy || draft !== null}
          onClick={() => void markResolved()}
          data-testid="git-conflict-mark-resolved"
        >
          Mark as resolved
        </Button>
      </div>
    </div>
  );
}
