// The confirm card for a Linear status comment (specs/linear-issue-tasks.md "Status comment"): when
// a task in a workspace with a Linear task link has ended, the Local Host drafts the comment and
// nothing is sent until the user clicks Post comment for exactly the draft shown.
import { useEffect, useMemo, useState } from "react";
import {
  createLinearMcpSource,
  type LinearStatusDraft,
  type LinearTaskLink,
  type LinearTaskOutcome,
} from "@orvlet/shared/linear-issues";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useBaseWorkspaceServices, useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { getTaskMeta, selectWorkspaceOrvletState, useOrvletSessionStore } from "@/store/orvletSessionStore.js";
import { paneWorkspaceKey } from "@/v4/paneLayoutTree.js";
import { acquireSessionsIndex, releaseSessionsIndex, type SessionsIndexScope } from "@/v4/sessionsIndexRegistry.js";

interface Props { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string; taskId: string | null }

function outcomeOf(status: string | undefined): LinearTaskOutcome | null {
  return status === "completed" ? "completed" : status === "error" ? "failed" : status === "stopped" ? "stopped" : null;
}

export function LinearStatusCommentCard(props: Props) {
  const linear = useBaseWorkspaceServices().linearService;
  const resolution = useWorkspaceServicesResolution(props.workspacePath, props.remoteSessionId, props.workspaceIdentity);
  const target = useMemo(() => ({
    workspacePath: props.workspacePath,
    ...(props.workspaceIdentity?.trim() ? { workspaceIdentity: props.workspaceIdentity.trim() } : {}),
  }), [props.workspacePath, props.workspaceIdentity]);
  const storeMeta = useOrvletSessionStore((state) => props.taskId
    ? getTaskMeta(selectWorkspaceOrvletState(state, props.workspacePath, props.workspaceIdentity), props.taskId)
    : null);
  const [indexSummary, setIndexSummary] = useState<{ status?: string; title?: string } | null>(null);
  const agentService = resolution.services.orvletAgentService;
  useEffect(() => {
    setIndexSummary(null);
    if (!props.taskId || !agentService) return;
    const scope: SessionsIndexScope = {
      workspaceKey: paneWorkspaceKey({ workspacePath: props.workspacePath, workspaceIdentity: props.workspaceIdentity }),
      workspacePath: props.workspacePath,
      ...(props.workspaceIdentity ? { workspaceIdentity: props.workspaceIdentity } : {}),
      ...(props.remoteSessionId ? { endpointKey: props.remoteSessionId } : {}),
    };
    const store = acquireSessionsIndex(scope, agentService);
    const sync = () => {
      const summary = store.getSessions().find((item) => item.sessionId === props.taskId);
      if (!summary) return;
      const mapped = summary.phase === "completedSuccess" ? "completed"
        : summary.phase === "completedInterrupted" ? "stopped"
        : summary.phase === "error" ? "error" : undefined;
      setIndexSummary({ ...(mapped ? { status: mapped } : {}), ...(summary.title ? { title: summary.title } : {}) });
    };
    const unsubscribe = store.subscribe(sync);
    sync();
    return () => { unsubscribe(); releaseSessionsIndex(scope, store); };
  }, [agentService, props.remoteSessionId, props.taskId, props.workspaceIdentity, props.workspacePath]);
  const status = storeMeta?.status ?? indexSummary?.status;
  const title = storeMeta?.title || indexSummary?.title;
  const outcome = outcomeOf(status);
  const [link, setLink] = useState<LinearTaskLink | null>(null);
  const [draft, setDraft] = useState<LinearStatusDraft | null>(null);
  const [editing, setEditing] = useState(false);
  const [editText, setEditText] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setLink(null); setDraft(null); setEditing(false); setError(null);
    void linear?.getTaskLink(target).then((value) => { if (live) setLink(value); }).catch(() => undefined);
    return () => { live = false; };
  }, [linear, target]);

  // Draft once the task has ended; drafting sends nothing.
  useEffect(() => {
    if (!linear || !link || !outcome || draft || link.comment || link.dismissedAt) return;
    let live = true;
    void linear.draftStatusComment({ ...target, outcome, summary: title?.trim() || `Task ${outcome}.` })
      .then((value) => { if (live) setDraft(value); })
      .catch((failure) => { if (live) setError(getErrorMessage(failure)); });
    return () => { live = false; };
  }, [linear, link, outcome, draft, target, title]);

  const mcp = useMemo(() => {
    if (link?.source.kind !== "mcp") return null;
    const serverName = link.source.serverName;
    const sync = resolution.services.mcpSyncService;
    return createLinearMcpSource({
      async listTools() {
        const inspected = await sync.inspectWorkspaceMcpServer?.({ ...target, serverName });
        if (!inspected) throw new Error("MCP tools are not available for this workspace.");
        return inspected.tools.map((tool) => tool.name);
      },
      async callTool(toolName, args, options) {
        const result = await sync.callWorkspaceMcpToolFromInspector?.({ ...target, serverName, toolName, arguments: args, confirmed: options.confirmed });
        if (!result) throw new Error("MCP tools are not available for this workspace.");
        if (result.outcome === "denied") throw new Error(result.message);
        if (result.outcome !== "done") throw new Error("Not run.");
        return result.result;
      },
    });
  }, [link, resolution.services, target]);

  if (!linear || !link || link.dismissedAt) return null;
  if (link.comment) {
    return <p className="text-ui-sm text-foreground-subtle px-3" data-testid="linear-status-comment-posted">Posted the status comment to {link.identifier}.</p>;
  }
  if (!outcome) return null;

  async function run(operation: () => Promise<void>) {
    setBusy(true); setError(null);
    try { await operation(); } catch (failure) { setError(getErrorMessage(failure)); } finally { setBusy(false); }
  }
  const post = () => run(async () => {
    if (!draft || !link) return;
    if (mcp) {
      const comment = await mcp.postComment(draft, { confirmedDigest: draft.digest });
      setLink(await linear.recordPostedComment({ ...target, draftDigest: draft.digest, comment }));
    } else {
      setLink(await linear.postStatusComment({ ...target, draft, confirmedDigest: draft.digest }));
    }
  });
  const applyEdit = () => run(async () => {
    if (!outcome) return;
    setDraft(await linear.draftStatusComment({ ...target, outcome, summary: title ?? "", body: editText }));
    setEditing(false);
  });
  const dismiss = () => run(async () => { setLink(await linear.dismissStatusComment(target)); });

  return <section aria-label={`Status comment for ${link.identifier}`} data-testid="linear-status-comment-card" className="mx-3 mb-2 flex flex-col gap-2 rounded border p-3">
    <p className="text-ui-sm font-medium">Status comment for {link.identifier}</p>
    <p className="text-ui-sm text-foreground-subtle">Nothing is sent until you post it. {link.source.kind === "mcp" ? `It is posted through the MCP server ${link.source.serverName}.` : "It is posted with your Linear API key."}</p>
    {editing ? <Textarea aria-label="Edit status comment" value={editText} maxLength={16_384} disabled={busy} onChange={(event) => setEditText(event.target.value)} />
      : <pre data-testid="linear-status-comment-draft" className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border p-2 text-ui-sm">{draft?.body ?? "Drafting…"}</pre>}
    <div className="flex gap-2">
      {editing ? <>
        <Button size="sm" disabled={busy || !editText.trim()} onClick={() => void applyEdit()}>Use this text</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => setEditing(false)}>Cancel</Button>
      </> : <>
        <Button size="sm" disabled={busy || !draft} onClick={() => void post()}>Post comment</Button>
        <Button size="sm" variant="ghost" disabled={busy || !draft} onClick={() => { setEditText(draft?.body ?? ""); setEditing(true); }}>Edit</Button>
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void dismiss()}>Don't post</Button>
      </>}
    </div>
    {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
  </section>;
}
