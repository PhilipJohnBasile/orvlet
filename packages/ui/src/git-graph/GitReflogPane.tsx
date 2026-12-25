import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useGitReflog } from "./useGitReflog.js";

export function GitReflogPane({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const reflog = useGitReflog(workspacePath, workspaceIdentity);
  const branchInputId = useId();
  const [selection, setSelection] = useState<{
    scope: typeof reflog.scope;
    data: typeof reflog.data;
    index: number;
  } | null>(null);
  const [branchName, setBranchName] = useState("");
  const selected =
    selection?.scope === reflog.scope && selection?.data === reflog.data
      ? reflog.data?.entries[selection.index]
      : undefined;
  useEffect(() => {
    setSelection(null);
    setBranchName("");
  }, [reflog.scope, reflog.data]);
  return (
    <section
      aria-label="Reflog history"
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-ui-lg font-medium">Local reflog</h2>
        <Button
          variant="outline"
          size="sm"
          disabled={reflog.loading || reflog.recovering}
          onClick={() => void reflog.refresh()}
        >
          Refresh reflog
        </Button>
      </div>
      <p className="text-ui-caption text-foreground-subtle">
        History on this workspace's Host only; nothing is fetched. Reflogs expire, may be disabled,
        and can disappear when branches are deleted. Pruned commit objects cannot be recovered.
      </p>
      {reflog.loading ? <p role="status">Reading reflog…</p> : null}
      {reflog.error ? (
        <p role="alert" className="break-words text-danger">
          {reflog.error}
        </p>
      ) : null}
      {reflog.success ? (
        <p role="status" className="break-words text-success">
          {reflog.success}
        </p>
      ) : null}
      {reflog.data?.truncated ? (
        <p className="text-ui-caption text-warning">
          Showing the latest 200 entries. Older entries are omitted.
        </p>
      ) : null}
      {reflog.data?.entries.length === 0 ? (
        <p>No reflog entries are available. This does not prove that no commits were lost.</p>
      ) : null}
      {reflog.data?.entries.length ? (
        <ul
          className="min-h-24 flex-1 overflow-auto rounded-lg border border-border"
          aria-label="Reflog entries"
        >
          {reflog.data.entries.map((entry, index) => (
            <li key={`${index}:${entry.commitId}`}>
              <button
                type="button"
                aria-current={selection?.index === index && Boolean(selected) ? "true" : undefined}
                disabled={reflog.recovering}
                data-reflog-commit={entry.commitId}
                className="flex w-full flex-col gap-1 border-b border-border px-3 py-2 text-left hover:bg-hover aria-[current=true]:bg-accent disabled:opacity-50"
                onClick={() => {
                  setSelection({ index, scope: reflog.scope, data: reflog.data });
                  setBranchName("");
                }}
              >
                <span className="break-words">{entry.message || "(No reflog message)"}</span>
                <span className="break-all text-ui-caption text-foreground-subtle">
                  {entry.selector} · {entry.commitId}
                </span>
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {selected ? (
        <form
          className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3"
          onSubmit={(event) => {
            event.preventDefault();
            void reflog.recover(selected.commitId, branchName);
          }}
        >
          <h3 className="font-medium">Recover selected commit</h3>
          <p className="break-all text-ui-caption">{selected.commitId}</p>
          <label htmlFor={branchInputId}>New branch name</label>
          <Input
            id={branchInputId}
            value={branchName}
            maxLength={200}
            required
            autoComplete="off"
            disabled={reflog.recovering}
            onChange={(event) => setBranchName(event.target.value)}
          />
          <p className="text-ui-caption text-foreground-subtle">
            Create a new branch at this exact commit. The current checkout and uncommitted files
            remain in place. Existing branch names are refused.
          </p>
          <Button type="submit" disabled={!branchName.trim() || reflog.recovering}>
            {reflog.recovering ? "Creating branch…" : "Create recovery branch"}
          </Button>
        </form>
      ) : null}
    </section>
  );
}
