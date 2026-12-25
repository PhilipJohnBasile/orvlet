import { useState } from "react";
import type { IGitService } from "@orvlet/services";
import { formatLfsSize, type GitLfsActionRequest, type GitLfsLock, type GitLfsOverview } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { useGitWorkbenchResource } from "./useGitWorkbenchResource.js";

const loadOverview = (gitService: IGitService, workspacePath: string, workspaceIdentity?: string) => gitService.getLfsOverview({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
type LfsAction = GitLfsActionRequest extends infer T ? (T extends { workspacePath: string } ? Omit<T, "workspacePath" | "workspaceIdentity"> : never) : never;

/** Git LFS tracking, transfer and locks with the real git-lfs (specs/git-lfs-management.md). */
export function GitLfsPane({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const lfs = useGitWorkbenchResource<GitLfsOverview>(workspacePath, loadOverview, workspaceIdentity);
  const confirm = useConfirmDialog();
  const requestChoice = useConfirmDialogStore((state) => state.requestChoice);
  const [pattern, setPattern] = useState("");
  const [remote, setRemote] = useState("origin");
  const [locks, setLocks] = useState<GitLfsLock[] | null>(null);
  const [lockError, setLockError] = useState("");
  const data = lfs.data;

  const act = async (action: LfsAction) => {
    const result = await lfs.run((gitService) => gitService.runLfsAction({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), ...action } as GitLfsActionRequest), (done) => done.message);
    if (result && (action.action === "lock" || action.action === "unlock")) await readLocks();
    return result;
  };
  const readLocks = async () => {
    setLockError("");
    try {
      setLocks((await lfs.gitService.listLfsLocks({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })).locks);
    } catch (error) {
      setLocks(null);
      setLockError(getErrorMessage(error));
    }
  };
  const push = async () => {
    const confirmed = await confirm({
      title: `Upload Git LFS objects to ${remote}?`,
      description: "git lfs push uploads the current branch's LFS content to that remote's LFS server.",
      confirmLabel: "Push LFS objects",
      testId: "git-lfs-push-confirm",
    });
    if (confirmed) await act({ action: "push", remote, confirmed: true });
  };
  const unlock = async (lock: GitLfsLock) => {
    const choice = await requestChoice({
      title: `Unlock ${lock.path}?`,
      description: lock.owner ? `Locked by ${lock.owner}. If this is someone else's lock, Git LFS requires forcing it; choose Force unlock only if you are sure.` : "Remove this lock.",
      confirmLabel: "Force unlock",
      cancelLabel: "Normal unlock",
      confirmVariant: "destructive",
      testId: "git-lfs-unlock-confirm",
    });
    if (choice === "dismiss") return;
    await act({ action: "unlock", lockId: lock.id, force: choice === "confirm" });
  };

  if (data && !data.installed) {
    return <p className="p-4 text-ui-base">Git LFS is not installed on this Host.</p>;
  }
  return (
    <section aria-label="Git LFS" className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-ui-lg font-medium">Git LFS {data?.version ? <span className="text-ui-caption text-foreground-subtle">{data.version}</span> : null}</h2>
        <Button variant="outline" size="sm" disabled={lfs.loading || lfs.busy} onClick={() => void lfs.refresh()}>Refresh</Button>
      </div>
      {lfs.loading ? <p role="status">Reading Git LFS state…</p> : null}
      {lfs.error ? <p role="alert" className="break-words text-danger">{lfs.error}</p> : null}
      {lfs.notice ? <p role="status" className="break-words text-success">{lfs.notice}</p> : null}
      <h3 className="font-medium">Tracked patterns</h3>
      {data?.patterns.length === 0 ? <p className="text-foreground-subtle">No patterns are tracked.</p> : null}
      <ul aria-label="Tracked patterns" className="flex flex-col gap-1">
        {data?.patterns.map((entry) => (
          <li key={`${entry.source}:${entry.pattern}`} className="flex items-center justify-between gap-2">
            <span className="font-mono">{entry.pattern} <span className="text-ui-caption text-foreground-subtle">({entry.source})</span></span>
            <Button size="sm" variant="ghost" disabled={lfs.busy} onClick={() => void act({ action: "untrack", pattern: entry.pattern })}>Untrack</Button>
          </li>
        ))}
      </ul>
      <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void act({ action: "track", pattern }).then((ok) => ok && setPattern("")); }}>
        <Input aria-label="Pattern to track" placeholder="*.psd" value={pattern} maxLength={200} onChange={(event) => setPattern(event.target.value)} />
        <Button type="submit" disabled={!pattern.trim() || lfs.busy}>Track</Button>
      </form>
      <h3 className="font-medium">Files</h3>
      {data?.files.length === 0 ? <p className="text-foreground-subtle">No files are stored with Git LFS.</p> : null}
      <ul aria-label="LFS files" className="rounded-lg border border-border">
        {data?.files.map((file) => (
          <li key={file.path} className="flex items-center gap-2 border-b border-border px-3 py-1.5 last:border-b-0" data-lfs-state={file.state}>
            <span className="min-w-0 flex-1 truncate font-mono">{file.path}</span>
            <span className="text-ui-caption text-foreground-subtle">{formatLfsSize(file.sizeBytes)} · {file.state === "materialized" ? "downloaded" : "pointer only"}</span>
            {file.state === "pointer" ? <Button size="sm" variant="outline" disabled={lfs.busy} onClick={() => void act({ action: "pull", paths: [file.path] })}>Download</Button> : null}
            <Button size="sm" variant="ghost" disabled={lfs.busy} onClick={() => void act({ action: "lock", path: file.path })}>Lock</Button>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" disabled={lfs.busy} onClick={() => void act({ action: "pull" })}>Pull all LFS content</Button>
        <Input aria-label="Remote" className="w-32" value={remote} onChange={(event) => setRemote(event.target.value)} />
        <Button variant="outline" disabled={lfs.busy || !remote.trim()} onClick={() => void push()}>Push LFS objects</Button>
      </div>
      <div className="flex items-center justify-between gap-2">
        <h3 className="font-medium">Locks</h3>
        <Button size="sm" variant="outline" disabled={lfs.busy} onClick={() => void readLocks()}>Read locks from the server</Button>
      </div>
      {lockError ? <p role="alert" className="break-words text-danger">{lockError}</p> : null}
      {locks?.length === 0 ? <p className="text-foreground-subtle">No locks.</p> : null}
      <ul aria-label="LFS locks" className="flex flex-col gap-1">
        {locks?.map((lock) => (
          <li key={lock.id} className="flex items-center justify-between gap-2">
            <span className="font-mono">{lock.path}</span>
            <span className="text-ui-caption text-foreground-subtle">{lock.owner} · {lock.lockedAt}</span>
            <Button size="sm" variant="ghost" disabled={lfs.busy} onClick={() => void unlock(lock)}>Unlock</Button>
          </li>
        ))}
      </ul>
    </section>
  );
}
