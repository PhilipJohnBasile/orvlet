// FileEditor's Diff tab surface (specs/file-editor.md, "File / Diff and conflict comparison"):
// Unified / Split view, ignore whitespace, hunk count, refresh, and optional unsaved draft diff.
import { useMemo, useState } from "react";
import type { GitDiffResult } from "@orvlet/shared";
import type { BundledTheme } from "@orvlet/shared/native-syntax";
import { RotateCcwIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { DiffViewer } from "@/components/ui/diff-viewer.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";

/** Counts unified diff hunk headers (`@@ ... @@`) in a patch string. */
export function countPatchHunks(patch: string | null | undefined): number {
  return summarizePatchChanges(patch).hunks;
}

/** Counts unified diff hunks, added lines, and deleted lines in a patch string. */
export function summarizePatchChanges(patch: string | null | undefined): {
  hunks: number;
  additions: number;
  deletions: number;
} {
  if (!patch) return { hunks: 0, additions: 0, deletions: 0 };
  let hunks = 0;
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@ ")) {
      hunks += 1;
      inHunk = true;
    } else if (line.startsWith("diff --git ")) {
      inHunk = false;
    } else if (inHunk) {
      if (line.startsWith("+") && !line.startsWith("+++ ")) additions += 1;
      else if (line.startsWith("-") && !line.startsWith("--- ")) deletions += 1;
    }
  }
  return { hunks, additions, deletions };
}

export function EditorDiffPanel({
  fileName,
  dirty,
  baseText,
  draftText,
  diffLoading,
  diffError,
  diffResult,
  fontSizePx,
  lightTheme,
  darkTheme,
  themeType,
  onRefresh,
}: {
  fileName: string;
  dirty: boolean;
  baseText: string;
  draftText: string;
  diffLoading: boolean;
  diffError: string;
  diffResult: GitDiffResult | null;
  fontSizePx: number;
  lightTheme: BundledTheme;
  darkTheme: BundledTheme;
  themeType: "light" | "dark";
  onRefresh: () => void;
}) {
  const [diffStyle, setDiffStyle] = useState<"unified" | "split">("unified");
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [sourceMode, setSourceMode] = useState<"git" | "draft">("git");
  const activeSource = dirty ? sourceMode : "git";
  const patchSummary = useMemo(() => summarizePatchChanges(diffResult?.patch), [diffResult?.patch]);
  const hunkCount = patchSummary.hunks;
  const changeSummaryLabel = useMemo(() => {
    const parts: string[] = [];
    if (patchSummary.additions > 0) {
      parts.push(`${patchSummary.additions} ${patchSummary.additions === 1 ? "addition" : "additions"}`);
    }
    if (patchSummary.deletions > 0) {
      parts.push(`${patchSummary.deletions} ${patchSummary.deletions === 1 ? "deletion" : "deletions"}`);
    }
    if (hunkCount > 0) {
      parts.push(`${hunkCount} ${hunkCount === 1 ? "hunk" : "hunks"}`);
    }
    return parts.join(", ");
  }, [hunkCount, patchSummary.additions, patchSummary.deletions]);

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col" data-testid="file-editor-diff">
      <div className="flex min-h-8 min-w-0 shrink-0 flex-wrap items-center gap-1.5 border-b border-border bg-background px-2.5 py-1 text-ui-xs text-foreground-subtle">
        {dirty ? (
          <SegmentedControl
            value={activeSource}
            onValueChange={setSourceMode}
            label="Diff source"
            className="shrink-0"
            options={[
              { value: "git", label: "Git", testId: "file-editor-diff-source-git" },
              { value: "draft", label: "Unsaved draft", testId: "file-editor-diff-source-draft" },
            ]}
          />
        ) : null}
        <SegmentedControl
          value={diffStyle}
          onValueChange={setDiffStyle}
          label="Diff layout"
          className="shrink-0"
          options={[
            { value: "unified", label: "Unified", testId: "file-editor-diff-unified" },
            { value: "split", label: "Split", testId: "file-editor-diff-split" },
          ]}
        />
        {activeSource === "git" ? (
          <Button
            type="button"
            size="xs"
            variant={ignoreWhitespace ? "selected" : "outline"}
            aria-pressed={ignoreWhitespace}
            onClick={() => setIgnoreWhitespace((value) => !value)}
            title="Hide whitespace-only changes"
            data-testid="file-editor-diff-whitespace"
          >
            Ignore whitespace
          </Button>
        ) : null}
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          {activeSource === "git" && hunkCount > 0 ? (
            <span
              className="inline-flex items-center gap-1.5 font-mono text-ui-xs tabular-nums text-foreground-subtle"
              aria-label={changeSummaryLabel}
              data-testid="file-editor-diff-hunks"
            >
              {patchSummary.additions > 0 ? (
                <span className="font-medium text-diff-added" data-testid="file-editor-diff-additions">
                  +{patchSummary.additions}
                </span>
              ) : null}
              {patchSummary.deletions > 0 ? (
                <span className="font-medium text-diff-removed" data-testid="file-editor-diff-deletions">
                  −{patchSummary.deletions}
                </span>
              ) : null}
              {patchSummary.additions > 0 || patchSummary.deletions > 0 ? (
                <span aria-hidden="true" className="text-foreground-subtlest">
                  ·
                </span>
              ) : null}
              <span className="text-foreground-subtlest">
                {hunkCount} {hunkCount === 1 ? "hunk" : "hunks"}
              </span>
            </span>
          ) : null}
          {activeSource === "git" ? (
            <Button
              type="button"
              size="icon-xs"
              variant="ghost"
              disabled={diffLoading}
              onClick={onRefresh}
              title="Refresh diff"
              aria-label="Refresh diff"
              data-testid="file-editor-diff-refresh"
            >
              <RotateCcwIcon className="size-3" aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>

      <div className="min-h-0 flex-1 overflow-auto p-2">
        {activeSource === "draft" ? (
          <DiffViewer
            oldFile={{ name: `${fileName} (on disk)`, contents: baseText }}
            newFile={{ name: `${fileName} (unsaved draft)`, contents: draftText }}
            diffStyle={diffStyle}
            diffClassName="block"
            fontSizePx={fontSizePx}
            lightTheme={lightTheme}
            darkTheme={darkTheme}
            themeType={themeType}
          />
        ) : diffLoading ? (
          <p className="p-2 text-ui-sm text-foreground-subtle" role="status">
            Reading the diff…
          </p>
        ) : diffError ? (
          <p className="p-2 text-ui-sm text-destructive" role="alert">
            {diffError}
          </p>
        ) : diffResult?.patch ? (
          <DiffViewer
            patch={diffResult.patch}
            diffStyle={diffStyle}
            ignoreWhitespace={ignoreWhitespace}
            diffClassName="block"
            fontSizePx={fontSizePx}
            lightTheme={lightTheme}
            darkTheme={darkTheme}
            themeType={themeType}
          />
        ) : (
          <p className="p-2 text-ui-sm text-foreground-subtle" role="status">
            {dirty
              ? "No saved Git changes for this file yet. Switch to Unsaved draft to review your edits."
              : "No Git changes for this file. The agent's edits are already in the saved file."}
          </p>
        )}
      </div>
    </div>
  );
}
