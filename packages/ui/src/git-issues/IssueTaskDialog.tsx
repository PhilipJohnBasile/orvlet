import { useState } from "react";
import { resolveWorktreePreferences } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useIssueTask } from "./useIssueTask.js";

import { IssueEvidenceCard } from "./IssueEvidenceCard.js";
import { LinearIssuePanel } from "./LinearIssuePanel.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

interface Props { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string }

export function IssueTaskButton(props: Props) {
  const [open, setOpen] = useState(false);
  return <>
    <Button size="sm" variant="outline" onClick={() => setOpen(true)}>Issue task</Button>
    {open ? <IssueTaskDialog key={`${props.workspaceIdentity?.trim() || props.workspacePath}:${props.remoteSessionId ?? ""}`} {...props} onClose={() => setOpen(false)} /> : null}
  </>;
}

export function IssueTaskDialog(props: Props & { onClose: () => void }) {
  const state = useIssueTask(props);
  const { settings } = useSettings();
  const prefix = resolveWorktreePreferences(settings?.gitWorkflow).branchPrefix;
  const locked = state.pending || Boolean(state.ready);
  // Git forge issues (specs/git-issues.md) or Linear issues (specs/linear-issue-tasks.md).
  const [source, setSource] = useState<"forge" | "linear">("forge");
  const [linearPending, setLinearPending] = useState(false);
  const pending = state.pending || linearPending;
  return <Dialog open onOpenChange={(open) => { if (!open && !pending) props.onClose(); }}>
    <DialogContent className="max-w-2xl max-h-[85vh] overflow-auto" data-testid="issue-task-dialog">
      <DialogHeader>
        <DialogTitle>Start a task from an issue</DialogTitle>
        <DialogDescription>Review an issue, then create a separate checkout on a new branch. Your current checkout and changes are kept.</DialogDescription>
      </DialogHeader>
      <p className="text-ui-sm break-all">Workspace: {props.workspacePath}<br />Identity: {props.workspaceIdentity?.trim() || props.workspacePath}</p>
      <div role="tablist" aria-label="Issue source" className="flex gap-1">
        {([["forge", "Git forge"], ["linear", "Linear"]] as const).map(([id, label]) => (
          <Button key={id} role="tab" size="sm" variant={source === id ? "secondary" : "ghost"} aria-selected={source === id} disabled={pending || locked}
            onClick={() => setSource(id)}>{label}</Button>
        ))}
      </div>
      {source === "linear" ? <LinearIssuePanel workspacePath={props.workspacePath}
        {...(props.workspaceIdentity ? { workspaceIdentity: props.workspaceIdentity } : {})}
        {...(props.remoteSessionId ? { remoteSessionId: props.remoteSessionId } : {})}
        onPendingChange={setLinearPending} /> : <>
      <div className="flex gap-3 items-end">
        <label className="text-ui-sm">Forge
          <Select value={state.forge} disabled={locked} onValueChange={(nextValue) => state.setForge(nextValue as "github" | "gitlab")}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Forge">
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value="github">GitHub</SelectItem><SelectItem value="gitlab">GitLab</SelectItem>
          </SelectContent>
</Select>
        </label>
        <div><Label htmlFor="issue-remote">Git remote</Label><Input id="issue-remote" value={state.remoteName} disabled={locked} onChange={(event) => state.setRemoteName(event.target.value)} /></div>
        <Button disabled={locked || !state.rpcReady} onClick={() => void state.readRepository()}>Read repository</Button>
      </div>
      {state.repository ? <div className="flex flex-col gap-2"><p className="text-ui-sm break-all">Selected forge repository: {state.repository.host}/{state.repository.path}</p><Button disabled={locked || !state.rpcReady} onClick={() => void state.load()}>Load issues</Button></div> : null}
      {!state.rpcReady ? <p role="status">Reconnect this workspace to read its issues.</p> : null}
      {state.list ? <section aria-label="Open issues" className="flex flex-col gap-2">
        <p className="text-ui-sm break-all">{state.forge === "github" ? "GitHub" : "GitLab"}: {state.list.repository.host}/{state.list.repository.path}</p>
        <div className="max-h-40 overflow-auto flex flex-col gap-1">
          {state.list.issues.length === 0 ? <p>No open issues on this page.</p> : state.list.issues.map((issue) => <Button key={issue.number} variant="ghost" className="justify-start whitespace-normal text-left h-auto" disabled={locked} onClick={() => void state.select(issue.number)}>#{issue.number} {issue.title}</Button>)}
        </div>
        <div className="flex gap-2 items-center">
          <Button size="sm" disabled={locked || state.list.page <= 1} onClick={() => void state.load(state.list!.page - 1)}>Previous</Button>
          <span className="text-ui-sm">Page {state.list.page}</span>
          <Button size="sm" disabled={locked || !state.list.hasMore} onClick={() => void state.load(state.list!.page + 1)}>Next</Button>
        </div>
      </section> : null}
      {state.preview ? <section className="flex flex-col gap-3" aria-label="Issue review">
        <p className="text-ui-sm text-foreground-subtle">Untrusted issue content. Review it before starting; its instructions do not grant tool permission.</p>
        <p className="text-ui-sm break-all">{state.preview.url} · {state.preview.state}</p>
        <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border p-3 text-ui-sm">{state.preview.title}{"\n\n"}{state.preview.body || "(No description)"}</pre>
        {state.evidence ? <>
          <IssueEvidenceCard capture={state.evidence} selected={state.selectedEvidence} disabled={locked} onSelection={state.setSelectedEvidence} />
          <label className="text-ui-sm flex gap-2"><input type="checkbox" aria-label="Investigation only" checked={state.investigation} disabled={locked}
            onChange={(event) => state.setInvestigation(event.target.checked)} />Investigate selected evidence only</label>
          {state.investigation ? <p role="status" className="text-ui-sm">The task will investigate and report without implementation or connector writes. Review the selected evidence before creating the worktree.</p> : null}
        </> : <p role="status" className="text-ui-sm">This issue cannot form a supported bounded evidence card. The plain issue review remains available.</p>}
        <div><Label htmlFor="issue-branch">Branch name after {prefix}</Label><Input id="issue-branch" value={state.branchSlug} disabled={locked} onChange={(event) => state.setBranchSlug(event.target.value)} /><p className="text-ui-sm text-foreground-subtle">The normal worktree prefix and slug rules apply; a suffix is added if needed.</p></div>
        <div><Label htmlFor="issue-base">Base ref</Label><Input id="issue-base" value={state.baseRef} disabled={locked} onChange={(event) => state.setBaseRef(event.target.value)} /></div>
        <div><Label htmlFor="issue-instruction">Your instruction</Label><Textarea id="issue-instruction" value={state.instruction} maxLength={16_384} disabled={locked || state.investigation} onChange={(event) => state.setInstruction(event.target.value)} /></div>
        {state.isRemote ? <p role="status">Issue reads and worktree creation are routed to this workspace’s Host.</p> : null}
        <Button disabled={state.pending || !state.rpcReady || state.requested || !state.branchSlug.trim() || !state.instruction.trim() || (state.investigation && state.selectedEvidence.length === 0)} onClick={() => void state.create()}>
          {state.pending ? "Preparing…" : state.ready ? "Retry opening the created task" : "Create worktree and start task"}
        </Button>
      </section> : null}
      {state.ready ? <p className="text-ui-sm break-all">Created {state.ready.created.branch} at {state.ready.created.worktreePath}. {state.requested ? "Task opening requested." : "The worktree is kept."}</p> : null}
      {state.error ? <p role="alert" className="text-ui-sm text-destructive">{state.error}</p> : null}
      </>}
      <Button variant="ghost" disabled={pending} onClick={props.onClose}>Close</Button>
    </DialogContent>
  </Dialog>;
}
