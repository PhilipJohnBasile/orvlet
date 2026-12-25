// Incoming cross-task messages bar for SessionPane (extracted from SessionPane.tsx, row 3494).
// Shows held cross-session messages for review and owns the inbound policy decision;
// the Local Host index is read through orvletTaskService only.
import { useCallback, useEffect, useRef, useState } from "react";
import type { CrossSessionInboundPolicy, CrossSessionPendingMessage } from "@orvlet/shared";
import { ORVLET_AGENT_PROVIDER } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { AlertTriangleIcon, InboxIcon, RefreshCw } from "lucide-react";
import type { useServices } from "@/hooks/useServices.js";

const INBOUND_POLICY_LABEL: Record<CrossSessionInboundPolicy, string> = {
  hold: "Hold",
  accept: "Accept",
  refuse: "Refuse",
};

export function TaskIncomingMessagesPanel({
  orvletTaskService,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  taskId,
  readOnly,
}: {
  orvletTaskService: ReturnType<typeof useServices>["orvletTaskService"];
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string | null;
  taskId: string;
  readOnly: boolean;
}) {
  const canRead =
    typeof orvletTaskService?.onDynamicWorkspaceEvent === "function" &&
    typeof orvletTaskService?.getTaskMeta === "function" &&
    typeof orvletTaskService?.getCrossSessionMessagePolicy === "function" &&
    typeof orvletTaskService?.listPendingCrossSessionMessages === "function";
  const [open, setOpen] = useState(false);
  const [policy, setPolicy] = useState<CrossSessionInboundPolicy>("hold");
  const [pending, setPending] = useState<CrossSessionPendingMessage[]>([]);
  const [loading, setLoading] = useState(false);
  const [savingPolicy, setSavingPolicy] = useState(false);
  const [resolvingId, setResolvingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const scopeKey = JSON.stringify([workspaceIdentity?.trim() || workspacePath, remoteSessionId ?? "", taskId]);
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;
  const generationRef = useRef(0);
  const indexedScope = useRef<string | null>(null);
  const [readyScope, setReadyScope] = useState<string | null>(null);

  const route = {
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
    taskId,
  };

  const refresh = useCallback(async () => {
    if (!canRead) return;
    const expectedScope = scopeKey;
    const generation = ++generationRef.current;
    setLoading(true);
    setError(null);
    try {
      // The task may be provisional or may have been archived since the previous read.
      const meta = await orvletTaskService.getTaskMeta({ ...route, forCrossSessionInbox: true });
      if (generation !== generationRef.current || scopeKeyRef.current !== expectedScope) return;
      if (!meta || meta.taskId !== taskId ||
          (meta.workspaceIdentity?.trim() || meta.workspacePath) !== (workspaceIdentity?.trim() || workspacePath) ||
          (meta.provider && meta.provider !== ORVLET_AGENT_PROVIDER)) {
        indexedScope.current = null;
        setReadyScope(null);
        setOpen(false);
        setPending([]);
        return;
      }
      indexedScope.current = expectedScope;
      setReadyScope(expectedScope);
      const [nextPolicy, nextPending] = await Promise.all([
        orvletTaskService.getCrossSessionMessagePolicy(route),
        orvletTaskService.listPendingCrossSessionMessages({ ...route, limit: 50 }),
      ]);
      if (generation !== generationRef.current || scopeKeyRef.current !== expectedScope) return;
      setPolicy(nextPolicy);
      setPending(nextPending);
    } catch (caught) {
      if (generation !== generationRef.current || scopeKeyRef.current !== expectedScope) return;
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (generation === generationRef.current && scopeKeyRef.current === expectedScope) {
        setLoading(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scopeKey tracks workspacePath, workspaceIdentity, remoteSessionId, and taskId.
  }, [canRead, orvletTaskService, scopeKey]);

  useEffect(() => {
    generationRef.current += 1;
    indexedScope.current = null;
    setReadyScope(null);
    setOpen(false);
    setPolicy("hold");
    setPending([]);
    setLoading(false);
    setSavingPolicy(false);
    setResolvingId(null);
    setError(null);
    setNotice(null);
  }, [canRead, scopeKey]);

  useEffect(() => {
    if (!canRead) return;
    // Subscribe before the initial read so an index write can't land between them.
    const subscription = orvletTaskService.onDynamicWorkspaceEvent({
      workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), ...(remoteSessionId ? { remoteSessionId } : {}),
    })(event => {
      if (event.type !== "workspace_task_inbox_changed" && event.type !== "workspace_task_list_changed") return;
      if ((event.taskId !== undefined && event.taskId !== taskId) ||
          ("remoteSessionId" in event && event.remoteSessionId && event.remoteSessionId !== remoteSessionId) ||
          (event.workspaceIdentity?.trim() || event.workspacePath) !== (workspaceIdentity?.trim() || workspacePath)) return;
      if (event.type === "workspace_task_inbox_changed") {
        if (event.taskId === taskId) void refresh();
      } else if (indexedScope.current !== scopeKey || event.reason === "auto_archive" ||
          event.reason === "task_archived" || event.reason === "task_deleted" || event.reason === "task_unarchived") {
        void refresh();
      }
    });
    void refresh();
    return () => {
      generationRef.current += 1;
      subscription.dispose();
    };
  }, [canRead, orvletTaskService, refresh, remoteSessionId, scopeKey, taskId, workspaceIdentity, workspacePath]);

  if (!canRead || (readyScope !== scopeKey && !error)) return null;

  const updatePolicy = async (nextPolicy: CrossSessionInboundPolicy) => {
    if (readOnly || typeof orvletTaskService.setCrossSessionMessagePolicy !== "function") return;
    const expectedScope = scopeKey;
    const previous = policy;
    setSavingPolicy(true);
    setError(null);
    setNotice(null);
    setPolicy(nextPolicy);
    try {
      await orvletTaskService.setCrossSessionMessagePolicy({ ...route, policy: nextPolicy });
      if (scopeKeyRef.current !== expectedScope) return;
      setNotice(`Inbound message policy set to ${INBOUND_POLICY_LABEL[nextPolicy]}.`);
    } catch (caught) {
      if (scopeKeyRef.current !== expectedScope) return;
      setPolicy(previous);
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (scopeKeyRef.current === expectedScope) setSavingPolicy(false);
    }
  };

  const resolveMessage = async (msg: CrossSessionPendingMessage, decision: "accept" | "refuse") => {
    if (readOnly || typeof orvletTaskService.resolvePendingCrossSessionMessage !== "function") return;
    const expectedScope = scopeKey;
    setResolvingId(msg.messageId);
    setError(null);
    setNotice(null);
    try {
      const outcome = await orvletTaskService.resolvePendingCrossSessionMessage({
        ...route,
        messageId: msg.messageId,
        decision,
        expectedFromTaskId: msg.fromTaskId,
        expectedContent: msg.content,
      });
      if (scopeKeyRef.current !== expectedScope) return;
      if (outcome === "accepted") {
        setNotice(`Accepted message from ${msg.fromTaskTitle || msg.fromTaskId}.`);
      } else if (outcome === "refused") {
        setNotice(`Refused message from ${msg.fromTaskTitle || msg.fromTaskId}.`);
      } else if (outcome === "preview_mismatch") {
        setError("Message content changed while waiting for review; list refreshed.");
      } else if (outcome === "stale_target") {
        setError("This task is no longer active to receive cross-task messages.");
      } else {
        setError("That message was already resolved.");
      }
      await refresh();
    } catch (caught) {
      if (scopeKeyRef.current !== expectedScope) return;
      setError(caught instanceof Error ? caught.message : String(caught));
    } finally {
      if (scopeKeyRef.current === expectedScope) setResolvingId(null);
    }
  };

  const expandedSurface = open || pending.length > 0;

  return (
    <section
      aria-label="Incoming messages"
      className={
        expandedSurface
          ? "mx-4 mt-2 rounded-lg border border-border bg-surface/70 px-3 py-1.5"
          : "px-5 pt-0.5 pb-1"
      }
      data-testid="task-incoming-messages-bar"
    >
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          aria-expanded={open}
          data-testid="task-incoming-messages-toggle"
          title={
            policy === "hold"
              ? "Cross-task messages are held for your review before entering this conversation."
              : policy === "accept"
                ? "Cross-task messages are accepted automatically."
                : "Cross-task messages are refused automatically."
          }
          onClick={() => {
            const next = !open;
            setOpen(next);
            if (next) void refresh();
          }}
          className={
            expandedSurface
              ? "inline-flex items-center gap-1.5 rounded text-ui-sm font-medium text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              : "inline-flex items-center gap-1.5 rounded px-1 py-0.5 text-ui-xs text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
          }
        >
          <InboxIcon className="size-3.5 text-foreground-subtle" aria-hidden="true" />
          <span>
            {expandedSurface
              ? "Incoming messages"
              : policy === "hold"
                ? "Incoming messages · Hold for review"
                : `Incoming messages · ${INBOUND_POLICY_LABEL[policy]}`}
          </span>
        </button>
        {expandedSurface ? (
          <>
            <Badge variant="outline" data-testid="task-incoming-policy-badge">
              Policy: {INBOUND_POLICY_LABEL[policy]}
            </Badge>
            {pending.length > 0 ? (
              <Badge variant="outline" className="border-warning/50 text-warning" data-testid="task-incoming-messages-count">
                {pending.length} pending
              </Badge>
            ) : null}
            <Button
              type="button"
              size="xs"
              variant="ghost"
              className="ml-auto"
              disabled={loading}
              data-testid="cross-session-inbox-refresh"
              onClick={() => void refresh()}
            >
              <RefreshCw className={loading ? "size-3 animate-spin" : "size-3"} aria-hidden="true" />
              Refresh
            </Button>
          </>
        ) : null}
      </div>
      {open ? (
        <div className="mt-2 space-y-2 border-t border-border pt-2" data-testid="task-incoming-messages-panel">
          <div className="flex flex-wrap items-center gap-2">
            <label htmlFor={`cross-session-policy-${taskId}`} className="text-ui-xs text-foreground-subtle">
              Inbound task messages
            </label>
            <Select value={policy} disabled={readOnly || savingPolicy} onValueChange={(nextValue) => void updatePolicy(nextValue as CrossSessionInboundPolicy)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" id={`cross-session-policy-${taskId}`} aria-label="Inbound message policy" data-testid="cross-session-policy-select">
<SelectValue />
</SelectTrigger>
<SelectContent>
              <SelectItem value="hold">Hold for review</SelectItem>
              <SelectItem value="accept">Accept automatically</SelectItem>
              <SelectItem value="refuse">Refuse incoming</SelectItem>
            </SelectContent>
</Select>
            {readOnly ? <span className="text-ui-xs text-foreground-subtle">Read-only task window</span> : null}
          </div>
          {notice ? (
            <p role="status" className="text-ui-xs text-foreground-subtle" data-testid="cross-session-inbox-notice">
              {notice}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-ui-xs text-destructive" data-testid="cross-session-inbox-error">
              {error}
            </p>
          ) : null}
          {pending.length === 0 ? (
            <p className="text-ui-xs text-foreground-subtle" data-testid="cross-session-inbox-empty">
              No incoming messages held for this task.
            </p>
          ) : (
            <ul className="max-h-60 space-y-2 overflow-auto" data-testid="cross-session-inbox-list">
              {pending.map((msg) => (
                <li key={msg.messageId} className="rounded-md border border-border bg-background p-2 text-ui-xs" data-testid={`cross-session-message-${msg.messageId}`}>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-medium text-foreground" data-testid={`cross-session-sender-${msg.messageId}`}>
                      {msg.fromTaskTitle ? `${msg.fromTaskTitle} (${msg.fromTaskId})` : msg.fromTaskId}
                    </span>
                    <Badge variant="outline" className="border-warning/50 text-warning" data-testid={`cross-session-untrusted-${msg.messageId}`}>
                      <AlertTriangleIcon className="mr-1 size-3" aria-hidden="true" />
                      Untrusted task content
                    </Badge>
                    <span className="ml-auto text-foreground-subtle">{new Date(msg.createdAt).toLocaleString()}</span>
                  </div>
                  <p className="mt-1 whitespace-pre-wrap break-words rounded border border-border bg-surface px-2 py-1 text-ui-sm text-foreground" data-testid={`cross-session-content-${msg.messageId}`}>
                    {msg.content}
                  </p>
                  <div className="mt-1.5 flex items-center gap-1.5">
                    <Button
                      type="button"
                      size="xs"
                      disabled={readOnly || resolvingId !== null}
                      data-testid={`cross-session-accept-${msg.messageId}`}
                      onClick={() => void resolveMessage(msg, "accept")}
                    >
                      Accept
                    </Button>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={readOnly || resolvingId !== null}
                      data-testid={`cross-session-refuse-${msg.messageId}`}
                      onClick={() => void resolveMessage(msg, "refuse")}
                    >
                      Refuse
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}
