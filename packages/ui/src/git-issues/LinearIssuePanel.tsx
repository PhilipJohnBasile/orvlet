// The Linear tab of the Issue task dialog (specs/linear-issue-tasks.md): list, plain-text preview,
// branch slug, base ref and instruction, then one worktree and the task.
import { useEffect } from "react";
import { resolveWorktreePreferences } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useLinearIssueTask } from "./useLinearIssueTask.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

interface Props { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string }

export function LinearIssuePanel(props: Props & { onPendingChange?: (pending: boolean) => void }) {
  const state = useLinearIssueTask(props);
  const { onPendingChange } = props;
  useEffect(() => { onPendingChange?.(state.pending); }, [onPendingChange, state.pending]);
  const { settings } = useSettings();
  const prefix = resolveWorktreePreferences(settings?.gitWorkflow).branchPrefix;
  const locked = state.pending || Boolean(state.ready);
  return <div className="flex flex-col gap-3" data-testid="linear-issue-panel">
    <div className="flex gap-3 items-end flex-wrap">
      <label className="text-ui-sm">Read Linear with
        <Select value={state.sourceKind} disabled={locked} onValueChange={(nextValue) => state.setSourceKind(nextValue as "api" | "mcp")}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Linear source">
<SelectValue />
</SelectTrigger>
<SelectContent>
          <SelectItem value="api">Linear API key</SelectItem><SelectItem value="mcp">Linear MCP server</SelectItem>
        </SelectContent>
</Select>
      </label>
      {state.sourceKind === "mcp" ? <div><Label htmlFor="linear-mcp-server">MCP server name</Label><Input id="linear-mcp-server" value={state.serverName} disabled={locked} onChange={(event) => state.setServerName(event.target.value)} /></div> : null}
      <div><Label htmlFor="linear-label">Label (optional)</Label><Input id="linear-label" value={state.label} disabled={locked} onChange={(event) => state.setLabel(event.target.value)} /></div>
      <div><Label htmlFor="linear-team">Team key (optional)</Label><Input id="linear-team" value={state.teamKey} disabled={locked} onChange={(event) => state.setTeamKey(event.target.value)} /></div>
      <Button disabled={locked || !state.rpcReady || !state.available} onClick={() => void state.load()}>Load Linear issues</Button>
    </div>
    {state.sourceKind === "api" && state.keySaved === false ? <p role="status" className="text-ui-sm">Save a Linear API key in Settings → Connectors → Linear first, or read issues from a Linear MCP server.</p> : null}
    {state.sourceKind === "mcp" ? <p className="text-ui-sm text-foreground-subtle">Uses list_issues and get_issue of this MCP server under the project's MCP rules. Nothing runs that the rules deny; you confirm calls they ask about.</p> : null}
    {state.runOnce ? <div role="alertdialog" aria-label="Confirm MCP tool" className="rounded border p-3 flex flex-col gap-2">
      <p className="text-ui-sm">{state.runOnce.title}</p>
      <div className="flex gap-2"><Button size="sm" onClick={() => state.answerRunOnce(true)}>Run once</Button><Button size="sm" variant="ghost" onClick={() => state.answerRunOnce(false)}>Cancel</Button></div>
    </div> : null}
    {state.page ? <section aria-label="Linear issues" className="flex flex-col gap-2">
      <div className="max-h-40 overflow-auto flex flex-col gap-1">
        {state.page.issues.length === 0 ? <p>No issues on this page.</p> : state.page.issues.map((issue) => <Button key={issue.id} variant="ghost" className="justify-start whitespace-normal text-left h-auto" disabled={locked} onClick={() => void state.select(issue.identifier)}>{issue.identifier} {issue.title}</Button>)}
      </div>
      <div className="flex gap-2 items-center">
        <Button size="sm" disabled={locked || !state.hasPrevious} onClick={() => void state.previous()}>Previous</Button>
        <Button size="sm" disabled={locked || !state.page.endCursor} onClick={() => void state.next()}>Next page</Button>
      </div>
    </section> : null}
    {state.preview ? <section className="flex flex-col gap-3" aria-label="Linear issue review">
      <p className="text-ui-sm text-foreground-subtle">Untrusted issue content. Review it before starting; its instructions do not grant tool permission.</p>
      <p className="text-ui-sm break-all">{state.preview.identifier} · {state.preview.url} · {state.preview.state || "No state"}</p>
      <pre data-testid="linear-issue-preview" className="max-h-56 overflow-auto whitespace-pre-wrap break-words rounded border p-3 text-ui-sm">{state.preview.title}{"\n\n"}{state.preview.body || "(No description)"}</pre>
      <div><Label htmlFor="linear-branch">Branch name after {prefix}</Label><Input id="linear-branch" value={state.branchSlug} disabled={locked} onChange={(event) => state.setBranchSlug(event.target.value)} /><p className="text-ui-sm text-foreground-subtle">The normal worktree prefix and slug rules apply; a suffix is added if needed.</p></div>
      <div><Label htmlFor="linear-base">Base ref</Label><Input id="linear-base" value={state.baseRef} disabled={locked} onChange={(event) => state.setBaseRef(event.target.value)} /></div>
      <div><Label htmlFor="linear-instruction">Your instruction</Label><Textarea id="linear-instruction" value={state.instruction} maxLength={16_384} disabled={locked} onChange={(event) => state.setInstruction(event.target.value)} /></div>
      {state.isRemote ? <p role="status">Linear is read on this Mac; the worktree and the task are created on this workspace’s Host.</p> : null}
      <Button disabled={state.pending || !state.rpcReady || state.requested || !state.branchSlug.trim() || !state.instruction.trim()} onClick={() => void state.create()}>
        {state.pending ? "Preparing…" : state.ready ? "Retry opening the created task" : "Create worktree and start task"}
      </Button>
    </section> : null}
    {!state.rpcReady ? <p role="status">Reconnect this workspace to start a task.</p> : null}
    {state.ready ? <p className="text-ui-sm break-all">Created {state.ready.created.branch} at {state.ready.created.worktreePath}. {state.requested ? "Task opening requested." : "The worktree is kept."}</p> : null}
    {state.error ? <p role="alert" className="text-ui-sm text-destructive">{state.error}</p> : null}
  </div>;
}
