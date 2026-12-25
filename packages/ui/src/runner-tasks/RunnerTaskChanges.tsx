// The runner's changes in the Runner tasks dialog (specs/cloud-runner-sessions.md, "Desktop: Runner
// tasks"): the changed files with their line counts and one file's patch at a time.
import { useMemo, useState } from "react";
import type { RunnerTaskDiffView } from "@orvlet/shared";
import { RUNNER_TASK_DIFF_DISPLAY_MAX_BYTES } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { LightweightDiffPreview } from "@/components/ui/lightweight-diff-preview.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { splitRunnerTaskPatch } from "@/runner-tasks/runnerTaskLabels.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";

/** Lines of one file's patch rendered at once; the rest is left to `git diff`. */
const FILE_PREVIEW_MAX_LINES = 3_000;

export function RunnerTaskChanges({ diff }: { diff: RunnerTaskDiffView }) {
  const codePreviewSettings = useOrvletStoreWithDefault((state) => state.codePreviewSettings, DEFAULT_CODE_PREVIEW_SETTINGS);
  const patches = useMemo(() => splitRunnerTaskPatch(diff.patch), [diff.patch]);
  const [selectedPath, setSelectedPath] = useState<string | null>(diff.files[0]?.path ?? null);
  if (diff.files.length === 0) {
    return (
      <p className="text-ui-sm text-foreground-subtle" data-testid="runner-task-no-changes">
        The runner made no changes.
      </p>
    );
  }
  const selected = patches.find((file) => file.path === selectedPath) ?? null;
  const shown = selected ? selected.lines.slice(0, FILE_PREVIEW_MAX_LINES) : [];
  return (
    <div className="flex min-h-0 flex-col gap-2" data-testid="runner-task-changes">
      {diff.truncated ? (
        <p className="text-ui-sm text-warning" data-testid="runner-task-diff-truncated">
          The diff is larger than {RUNNER_TASK_DIFF_DISPLAY_MAX_BYTES / 1024 / 1024} MiB; the first part is shown. See the rest
          with git diff {diff.from.slice(0, 12)} {diff.to.slice(0, 12)}.
        </p>
      ) : null}
      <ul className="flex max-h-32 flex-col overflow-auto rounded border border-border" aria-label="Changed files">
        {diff.files.map((file) => (
          <li key={file.path}>
            <button
              type="button"
              className={cn(
                "flex w-full items-center justify-between gap-3 px-2 py-1 text-left text-ui-sm hover:bg-surface-hover",
                file.path === selectedPath && "bg-surface-hover",
              )}
              data-testid={`runner-task-file-${file.path}`}
              onClick={() => setSelectedPath(file.path)}
            >
              <span className="min-w-0 truncate font-mono">{file.path}</span>
              <span className="shrink-0 font-mono">
                {file.added === null ? (
                  <span className="text-foreground-subtle">binary</span>
                ) : (
                  <>
                    <span className="text-diff-added">+{file.added}</span>{" "}
                    <span className="text-diff-removed">−{file.deleted}</span>
                  </>
                )}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {selected ? (
        <>
          <LightweightDiffPreview
            className="max-h-72 rounded border border-border"
            codePreviewSettings={codePreviewSettings}
            lines={shown}
            data-testid="runner-task-file-diff"
          />
          {selected.lines.length > shown.length ? (
            <p className="text-ui-xs text-foreground-subtle">
              Showing the first {FILE_PREVIEW_MAX_LINES.toLocaleString()} lines of this file's changes.
            </p>
          ) : null}
        </>
      ) : selectedPath ? (
        <p className="text-ui-sm text-foreground-subtle">This file's patch is past the part that is shown.</p>
      ) : null}
    </div>
  );
}
