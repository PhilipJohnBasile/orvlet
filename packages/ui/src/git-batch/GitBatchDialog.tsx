import { useMemo, useState } from "react";
import type { GitBatchAction } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { batchTargetKey } from "./batchModel.js";
import { useGitBatch } from "./useGitBatch.js";

export function GitBatchButton({ workspacePath, workspaceIdentity, remoteSessionId, additionalFolders, onChanged }: {
  workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string; additionalFolders: readonly string[]; onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const current = useMemo(() => ({ workspacePath, workspaceIdentity, remoteSessionId, label: workspacePath,
    isRemote: Boolean(workspaceIdentity?.trim() || remoteSessionId), remoteName: "origin" }), [workspacePath, workspaceIdentity, remoteSessionId]);
  const batch = useGitBatch(current, additionalFolders, open);
  const confirm = useConfirmDialog();
  const inspecting = batch.rows.some((row) => row.pending);
  async function start(action: GitBatchAction) {
    const selected = batch.rows.filter((row) => batch.selected.has(batchTargetKey(row.target)));
    if (!selected.length || batch.busy || inspecting) return;
    const accepted = await confirm({ title: action === "fetch" ? "Fetch selected repositories?" : "Pull selected repositories?",
      description: `${selected.map((row) => `${row.target.label} (${row.target.isRemote ? "remote Host" : "local Host"}, remote ${row.target.remoteName})`).join("; ")}. ${action === "pull" ? "Only clean branches with a matching upstream may fast-forward. Diverged branches will fail without rebasing or resetting." : "This updates remote-tracking references without updating checkouts."} Each repository keeps its own result.`,
      confirmLabel: action === "fetch" ? "Fetch selected" : "Pull selected" });
    if (accepted) { await batch.run(action); onChanged(); }
  }
  return <>
    <Button variant="outline" size="sm" onClick={() => setOpen(true)}>Batch fetch / pull</Button>
    <Dialog open={open} onOpenChange={(next) => { if (!batch.busy) setOpen(next); }}>
      <DialogContent className="max-h-[85vh] max-w-3xl overflow-y-auto">
        <DialogTitle>Selected-repository fetch and pull</DialogTitle>
        <DialogDescription>Select from up to 32 open workspaces and the current project's folders. Each operation runs on the repository's own Host. Remote failures never fall back to this Mac.</DialogDescription>
        <div className="space-y-3">
          {batch.rows.map((row) => {
            const key = batchTargetKey(row.target);
            return <div key={key} className="space-y-2 rounded border border-border p-3 text-ui-sm">
              <label className="flex items-start gap-2">
                <Checkbox checked={batch.selected.has(key)} disabled={batch.busy || inspecting} onCheckedChange={() => batch.toggle(key)} aria-label={`Select ${row.target.label}`} />
                <span className="min-w-0 break-all">{row.target.label}<span className="block text-foreground-subtle">{row.target.isRemote ? "Remote Host" : "Local Host"} · {row.target.workspaceIdentity || row.target.workspacePath}</span></span>
              </label>
              <label className="flex items-center gap-2">Remote<Input aria-label={`Remote for ${row.target.label}`} value={row.target.remoteName ?? "origin"} disabled={batch.busy || inspecting} onChange={(event) => batch.setRemote(key, event.target.value)} className="max-w-48" /></label>
              {row.plan ? <p>Branch: {row.plan.branch ?? "detached"} · Upstream: {row.plan.upstreamBranch ?? "none"} · Remotes: {row.plan.remotes.join(", ") || "none"}</p> : null}
              {row.plan?.pullBlocked ? <p className="text-foreground-subtle">Pull unavailable: {row.plan.pullBlocked}</p> : null}
              {row.pending ? <p role="status">Working…</p> : null}
              {row.error ? <p role="alert" className="text-destructive">{row.error}</p> : null}
              {row.operationError ? <p role="alert" className="text-destructive">{row.operationError}</p> : null}
              {row.result ? <p role="status">{row.result.action}: {row.result.status} — {row.result.message}</p> : null}
            </div>;
          })}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" disabled={batch.busy || inspecting} onClick={() => void batch.refresh()}>Refresh previews</Button>
          <Button disabled={batch.busy || inspecting || batch.selected.size === 0} onClick={() => void start("fetch")}>Fetch selected</Button>
          <Button disabled={batch.busy || inspecting || batch.selected.size === 0} onClick={() => void start("pull")}>Pull selected (fast-forward only)</Button>
          <Button variant="outline" disabled={batch.busy} onClick={() => setOpen(false)}>Close</Button>
        </div>
      </DialogContent>
    </Dialog>
  </>;
}
