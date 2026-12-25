import { useId } from "react";
import { Button } from "@/components/ui/button.js";
import { useGitConflictPreview } from "./useGitConflictPreview.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

export function GitConflictPreviewPane({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const preview = useGitConflictPreview(workspacePath, workspaceIdentity);
  const selectId = useId();
  const target = preview.data?.targets.find((entry) => entry.ref === preview.selectedRef);
  const result = preview.result;
  return (
    <section
      aria-label="Target branch conflict preview"
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-ui-lg font-medium">Target branch conflict preview</h2>
        <Button
          variant="outline"
          size="sm"
          disabled={preview.loading || preview.computing}
          onClick={() => void preview.refresh()}
        >
          Refresh targets
        </Button>
      </div>
      <p className="text-ui-caption text-foreground-subtle">
        Compute a three-way merge of committed HEAD and a branch already on this Host. Nothing is
        fetched or applied. Staged, unstaged and untracked changes are excluded; your checkout stays
        unchanged.
      </p>
      {preview.loading ? <p role="status">Reading preview targets…</p> : null}
      {preview.error ? (
        <p role="alert" className="whitespace-pre-wrap break-words text-danger">
          {preview.error}
        </p>
      ) : null}
      {preview.data ? (
        <>
          <p className="break-all text-ui-caption">
            HEAD ({preview.data.headRef ?? "detached"}): <code>{preview.data.headCommitId}</code>
          </p>
          <label htmlFor={selectId}>Target branch</label>
          <Select value={toSelectValue(preview.selectedRef)} disabled={preview.computing} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return preview.select(nextValue); }}>
<SelectTrigger size="sm" className="h-7 min-w-0 text-ui-sm" id={selectId}>
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value={SELECT_EMPTY_VALUE} disabled>
              Select a branch
            </SelectItem>
            {preview.data.targets.map((entry) => (
              <SelectItem value={entry.ref} key={entry.ref}>
                {entry.ref.replace(/^refs\//u, "")} · {entry.commitId.slice(0, 12)}
              </SelectItem>
            ))}
          </SelectContent>
</Select>
          {preview.data.truncated ? (
            <p className="text-ui-caption text-warning">
              Only the first 500 refs are considered. Additional targets are omitted.
            </p>
          ) : null}
          {target ? (
            <p className="break-all text-ui-caption">
              Target: <code>{target.commitId}</code>
            </p>
          ) : null}
          <Button disabled={!target || preview.computing} onClick={() => void preview.compute()}>
            {preview.computing ? "Computing preview…" : "Compute conflict preview"}
          </Button>
        </>
      ) : null}
      {result ? (
        <div
          className="flex min-w-0 flex-col gap-2 rounded-lg border border-border bg-card p-3"
          data-preview-status={result.status}
        >
          <h3 className="font-medium" role="status">
            {result.status === "clean"
              ? "No merge conflicts"
              : result.status === "conflicts"
                ? "Merge conflicts found"
                : result.status === "stale"
                  ? "Preview is stale"
                  : "Preview is unsupported"}
          </h3>
          <p className="break-words">{result.reason}</p>
          <p className="break-all text-ui-caption">
            {result.headCommitId} → {result.targetRef} at {result.targetCommitId}
          </p>
          {result.conflicts.length ? (
            <ul aria-label="Conflicting paths" className="list-inside list-disc">
              {result.conflicts.map((path) => (
                <li key={path} className="whitespace-pre-wrap break-all">
                  {path}
                </li>
              ))}
            </ul>
          ) : null}
          {result.messages.length ? (
            <details>
              <summary className="cursor-pointer">Git merge details</summary>
              <ul className="mt-2 flex flex-col gap-2">
                {result.messages.map((message, index) => (
                  <li key={index} className="whitespace-pre-wrap break-words text-ui-caption">
                    <strong>{message.kind}</strong>: {message.text}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          <p className="text-ui-caption text-foreground-subtle">
            This result is bound to the commits shown. Refresh after external Git changes. It does
            not predict whether uncommitted work allows a checkout or merge.
          </p>
        </div>
      ) : null}
    </section>
  );
}
