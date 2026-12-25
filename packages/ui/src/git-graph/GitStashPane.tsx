import { useEffect, useId, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { GitPaneConflictView } from "@/GitPane/GitPaneConflictView.js";
import { useGitStashes } from "./useGitStashes.js";

export function GitStashPane({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const stashes = useGitStashes(workspacePath, workspaceIdentity);
  const confirm = useConfirmDialog();
  const inputId = useId();
  const [name, setName] = useState("");
  const [recoveryName, setRecoveryName] = useState("");
  const [includeUntracked, setIncludeUntracked] = useState(false);
  const [restoreIndex, setRestoreIndex] = useState(true);
  const [conflictPath, setConflictPath] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    setName("");
    setRecoveryName("");
    setIncludeUntracked(false);
    setRestoreIndex(true);
    setConflictPath(null);
  }, [stashes.scope]);
  const disabled = stashes.busy || stashes.loading || !stashes.data || stashes.data.truncated;
  const selected = stashes.selected;
  const create = async () => {
    if (
      !(await confirm({
        title: "Create named stash?",
        description: `Git will capture changes in the entire checkout (${stashes.data?.repoRoot ?? workspacePath}) and remove them from the working tree and index. ${includeUntracked ? "Nonignored untracked files are included." : "Untracked files remain in place."} Ignored files remain in place.`,
        confirmLabel: "Create stash",
        testId: "git-stash-create-confirm",
      }))
    )
      return;
    await stashes.mutate({ action: "create", name, includeUntracked, confirmed: true });
  };
  const actOnSelected = async (action: "apply" | "pop" | "drop") => {
    if (!selected) return;
    const description =
      action === "drop"
        ? `Remove stash@{${selected.index}} (${selected.commitId}) from the stash list. The checkout stays unchanged. Durable recovery copies of all observed entries are retained.`
        : `Apply ${selected.commitId} to this checkout${restoreIndex ? " and restore its staged state" : " without restoring its staged state"}. A clean checkout is required. ${action === "pop" ? "Remove the list entry only after successful apply; retain a recovery copy." : "Keep the list entry and a recovery copy."} A conflict may leave partial changes to resolve.`;
    if (
      !(await confirm({
        title: `${action === "drop" ? "Drop" : action === "pop" ? "Pop" : "Apply"} selected stash?`,
        description,
        confirmLabel:
          action === "drop" ? "Drop stash" : action === "pop" ? "Pop stash" : "Apply stash",
        ...(action === "drop" ? { confirmVariant: "destructive" as const } : {}),
        testId: `git-stash-${action}-confirm`,
      }))
    )
      return;
    if (action === "drop")
      await stashes.mutate({
        action,
        index: selected.index,
        commitId: selected.commitId,
        confirmed: true,
      });
    else
      await stashes.mutate({
        action,
        index: selected.index,
        commitId: selected.commitId,
        restoreIndex,
        confirmed: true,
      });
  };
  const restore = async (commitId: string) => {
    if (
      !(await confirm({
        title: "Restore recovery copy to stash list?",
        description: `Add ${commitId} to the stash list as “${recoveryName.trim()}”. The checkout and recovery copy remain unchanged.`,
        confirmLabel: "Restore to stash list",
        testId: "git-stash-restore-confirm",
      }))
    )
      return;
    await stashes.mutate({ action: "restore", commitId, name: recoveryName, confirmed: true });
  };
  return (
    <section
      aria-label="Stash browser"
      className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground"
    >
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-ui-lg font-medium">Stashes</h2>
        <Button
          size="sm"
          variant="outline"
          disabled={stashes.loading || stashes.busy}
          onClick={() => void stashes.refresh()}
        >
          Refresh stashes
        </Button>
      </div>
      <p className="text-ui-caption text-foreground-subtle">
        Whole checkout on this workspace's Host. Nothing is fetched. Avoid concurrent external stash
        writes: Git removes list entries by position, so an external edit after the final check can
        still change the target. Recovery copies cover the entries observed before removal.
      </p>
      {stashes.loading ? <p role="status">Reading stashes…</p> : null}
      {stashes.busy ? <p role="status">Updating stashes…</p> : null}
      {stashes.error ? (
        <p role="alert" className="break-words text-danger">
          {stashes.error}
        </p>
      ) : null}
      {stashes.message ? (
        <p role="status" className="break-words text-success">
          {stashes.message}
        </p>
      ) : null}
      {stashes.data?.truncated ? (
        <p className="text-warning">
          Only the newest 200 entries are shown. Manage older entries with Git before using stash
          actions.
        </p>
      ) : null}
      <form
        className="flex flex-col gap-2 rounded-lg border border-border p-3"
        onSubmit={(event) => {
          event.preventDefault();
          void create();
        }}
      >
        <label htmlFor={inputId}>Stash name</label>
        <Input
          id={inputId}
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={200}
          required
          disabled={disabled}
        />
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={includeUntracked}
            disabled={disabled}
            onChange={(event) => setIncludeUntracked(event.target.checked)}
          />
          Include nonignored untracked files
        </label>
        <Button type="submit" disabled={disabled || !name.trim()}>
          Create stash
        </Button>
      </form>
      {stashes.data?.entries.length === 0 ? <p>No stash entries.</p> : null}
      <ul
        aria-label="Stash entries"
        className="max-h-52 shrink-0 overflow-auto rounded-lg border border-border"
      >
        {stashes.data?.entries.map((entry) => (
          <li key={`${entry.index}:${entry.commitId}`}>
            <button
              type="button"
              data-stash-commit={entry.commitId}
              aria-current={entry === selected ? "true" : undefined}
              disabled={stashes.busy}
              className="flex w-full flex-col gap-1 border-b border-border px-3 py-2 text-left hover:bg-hover aria-[current=true]:bg-accent disabled:opacity-50"
              onClick={() => void stashes.select(entry)}
            >
              <span className="break-words">
                {`stash@{${entry.index}}`} · {entry.message}
              </span>
              <span className="break-all text-ui-caption text-foreground-subtle">
                {entry.commitId}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {selected ? (
        <div className="flex flex-col gap-2 rounded-lg border border-border p-3">
          <h3 className="font-medium">Selected stash</h3>
          <p className="break-all text-ui-caption">{selected.commitId}</p>
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={restoreIndex}
              disabled={disabled}
              onChange={(event) => setRestoreIndex(event.target.checked)}
            />
            Restore staged state
          </label>
          <div className="flex gap-2">
            <Button disabled={disabled} onClick={() => void actOnSelected("apply")}>
              Apply
            </Button>
            <Button
              variant="secondary"
              disabled={disabled}
              onClick={() => void actOnSelected("pop")}
            >
              Pop
            </Button>
            <Button
              variant="destructive"
              disabled={disabled}
              onClick={() => void actOnSelected("drop")}
            >
              Drop
            </Button>
          </div>
          {stashes.previewLoading ? <p role="status">Reading stash preview…</p> : null}
          {stashes.preview?.sections.map((section) => (
            <details key={section.kind} open className="min-w-0">
              <summary className="font-medium capitalize">{section.kind} changes</summary>
              {section.truncated ? (
                <p className="text-warning">
                  Preview cut at 512 KiB; this is not the complete patch.
                </p>
              ) : null}
              <pre
                data-stash-preview={section.kind}
                className="max-h-60 overflow-auto rounded bg-surface p-2 font-mono text-code-sm whitespace-pre"
              >
                {section.patch || "No changes in this category."}
              </pre>
            </details>
          ))}
        </div>
      ) : null}
      {stashes.data?.conflicts.length ? (
        <div className="flex flex-col gap-2 rounded-lg border border-warning p-3">
          <h3 className="font-medium">Resolve checkout conflicts</h3>
          {stashes.data.conflictsTruncated ? (
            <p className="text-warning">
              Only the first 200 conflicts are shown. Resolve them and refresh, or use the Git
              review pane.
            </p>
          ) : null}
          <p className="text-ui-caption">
            The stash is retained. Review each file; Mark as resolved stages it after confirmation.
            No commit is created.
          </p>
          {stashes.data.conflicts.map((path) => (
            <Button key={path} size="sm" variant="outline" onClick={() => setConflictPath(path)}>
              {path}
            </Button>
          ))}
          {conflictPath && stashes.data.conflicts.includes(conflictPath) ? (
            <GitPaneConflictView
              key={`${stashes.data.repositoryId}:${conflictPath}`}
              workspacePath={stashes.data.repoRoot}
              workspaceIdentity={workspaceIdentity}
              path={conflictPath}
              displayName={conflictPath}
              revision={revision}
              codeFontSizePx={12}
              onChanged={() => {
                setRevision((current) => current + 1);
                void stashes.refresh();
              }}
            />
          ) : null}
        </div>
      ) : null}
      <details className="rounded-lg border border-border p-3" data-testid="git-stash-recoveries">
        <summary className="font-medium">
          Recovery copies ({stashes.data?.recoveries.length ?? 0})
        </summary>
        <p className="my-2 text-ui-caption text-foreground-subtle">
          Git refs keep these objects reachable across app restarts and normal garbage collection.
          They remain after restoration. This is not an off-disk backup.
        </p>
        <label htmlFor={`${inputId}-recovery`}>Restored stash name</label>
        <Input
          id={`${inputId}-recovery`}
          value={recoveryName}
          onChange={(event) => setRecoveryName(event.target.value)}
          maxLength={200}
          disabled={disabled}
        />
        {stashes.data?.recoveriesTruncated ? (
          <p className="text-warning">
            Only 200 recovery copies are shown. Inspect refs/orvlet/stash-recovery with Git for the
            rest.
          </p>
        ) : null}
        {stashes.data?.recoveries.map((entry) => (
          <div
            key={entry.commitId}
            data-stash-recovery={entry.commitId}
            className="my-2 flex flex-col gap-1 border-t border-border pt-2"
          >
            <p className="break-words">{entry.message}</p>
            <p className="break-all text-ui-caption">{entry.commitId}</p>
            <Button
              size="sm"
              variant="outline"
              disabled={disabled || !recoveryName.trim()}
              onClick={() => void restore(entry.commitId)}
            >
              Restore to stash list
            </Button>
          </div>
        ))}
      </details>
    </section>
  );
}
