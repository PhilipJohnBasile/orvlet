import { useCallback, useEffect, useState } from "react";
import type { IGitService } from "@orvlet/services";
import type { GitCommitHunksResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useGitWorkbenchResource } from "./useGitWorkbenchResource.js";

function hunkKey(path: string, hunk: { oldStart: number; newStart: number; fingerprint: string }) {
  return `${path}\u0000${hunk.oldStart}\u0000${hunk.newStart}\u0000${hunk.fingerprint}`;
}

/** Copies selected hunks of one commit into a new commit on the current branch. */
export function GitHunkPickPane({ workspacePath, workspaceIdentity, commitId }: { workspacePath: string; workspaceIdentity?: string; commitId: string | null }) {
  const load = useCallback(
    (gitService: IGitService, path: string, workspaceIdentity?: string) => gitService.getCommitHunks({ workspacePath: path, ...(workspaceIdentity ? { workspaceIdentity } : {}), commitId: commitId! }),
    [commitId],
  );
  const hunks = useGitWorkbenchResource<GitCommitHunksResult>(workspacePath, commitId ? load : null, workspaceIdentity);
  const confirm = useConfirmDialog();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [message, setMessage] = useState("");
  const { refresh } = hunks;

  useEffect(() => {
    setSelected(new Set());
    setMessage("");
    void refresh();
  }, [commitId, refresh]);
  useEffect(() => {
    if (hunks.data) setMessage((current) => current || `Pick from ${hunks.data!.commitId.slice(0, 7)}: ${hunks.data!.subject}`);
  }, [hunks.data]);

  if (!commitId) {
    return <p className="p-4 text-ui-base text-foreground-subtle">Select a commit in the commit graph and choose “Pick hunks”.</p>;
  }
  const toggle = (key: string, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  const pick = async () => {
    if (!hunks.data || selected.size === 0) return;
    const selections = hunks.data.files.flatMap((file) =>
      file.hunks
        .filter((hunk) => selected.has(hunkKey(file.path, hunk)))
        .map((hunk) => ({ path: file.path, oldStart: hunk.oldStart, oldLines: hunk.oldLines, newStart: hunk.newStart, newLines: hunk.newLines, fingerprint: hunk.fingerprint })),
    );
    const confirmed = await confirm({
      title: `Commit ${selections.length} picked hunk${selections.length === 1 ? "" : "s"}?`,
      description: "Orvlet applies the selected hunks to the current branch and commits them as one new commit. Nothing is pushed.",
      confirmLabel: "Create commit",
      testId: "git-hunk-pick-confirm",
    });
    if (!confirmed) return;
    const result = await hunks.run(
      (gitService) => gitService.pickCommitHunks({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), commitId, hunks: selections, message, confirmed: true }),
      (picked) => `Created ${picked.commitId.slice(0, 7)} with ${picked.pickedHunks} hunk${picked.pickedHunks === 1 ? "" : "s"}.`,
      { reload: false },
    );
    if (result) setSelected(new Set());
  };

  return (
    <section aria-label="Pick hunks" className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground">
      <h2 className="text-ui-lg font-medium">Pick hunks from {commitId.slice(0, 7)}</h2>
      {hunks.loading ? <p role="status">Reading the commit…</p> : null}
      {hunks.error ? <p role="alert" className="break-words text-danger">{hunks.error}</p> : null}
      {hunks.notice ? <p role="status" className="break-words text-success">{hunks.notice}</p> : null}
      {hunks.data?.files.map((file) => (
        <div key={file.path} className="rounded-lg border border-border">
          <div className="border-b border-border bg-surface/60 px-3 py-1.5 font-mono text-ui-caption">
            {file.oldPath ? `${file.oldPath} → ` : ""}{file.path}
            {file.isBinary ? " · binary, no hunks" : ""}
          </div>
          {file.hunks.map((hunk) => {
            const key = hunkKey(file.path, hunk);
            return (
              <label key={key} className="flex gap-2 border-b border-border px-3 py-2 last:border-b-0">
                <Checkbox
                  aria-label={`Pick ${file.path} hunk at line ${hunk.newStart}`}
                  checked={selected.has(key)}
                  onCheckedChange={(checked) => toggle(key, checked === true)}
                />
                <pre className="min-w-0 flex-1 overflow-x-auto font-mono text-ui-caption">
                  {`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@ ${hunk.section}\n`}
                  {hunk.lines.map((line) => `${line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "}${line.text}`).join("\n")}
                </pre>
              </label>
            );
          })}
        </div>
      ))}
      {hunks.data ? (
        <div className="flex flex-col gap-2">
          <Textarea aria-label="Commit message" rows={2} value={message} onChange={(event) => setMessage(event.target.value)} />
          <p className="text-ui-caption text-foreground-subtle">The index must be empty; files with uncommitted changes that the hunks touch are refused.</p>
          <Button disabled={selected.size === 0 || !message.trim() || hunks.busy} onClick={() => void pick()}>
            {hunks.busy ? "Committing…" : `Commit ${selected.size} selected hunk${selected.size === 1 ? "" : "s"}`}
          </Button>
        </div>
      ) : null}
    </section>
  );
}
