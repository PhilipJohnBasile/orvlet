// Held guest requests in the owner's task (specs/collab-guest-inbox-row3155.md). The Local Host
// inbox service owns the records; this panel lists them and asks that owner to send or dismiss one.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { CollabInboxRequestView } from "@orvlet/shared/collab-inbox";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import type { CollabTaskScope } from "@/collab/collabStore.js";
import type { CollabInboxUiService } from "@/collab/collabInboxService.js";

function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function CollabInboxPanel({
  sessionId,
  scope,
  service,
}: {
  sessionId: string;
  scope: CollabTaskScope;
  service: CollabInboxUiService | null;
}) {
  const [requests, setRequests] = useState<CollabInboxRequestView[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const task = useMemo(
    () => ({
      taskId: scope.taskId,
      workspacePath: scope.workspacePath,
      ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
      ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}),
    }),
    [scope.remoteSessionId, scope.taskId, scope.workspaceIdentity, scope.workspacePath],
  );
  const reload = useCallback(async () => {
    if (!service) return;
    try {
      setRequests(await service.list({ sessionId, task }));
    } catch {
      setRequests([]);
    }
  }, [service, sessionId, task]);

  useEffect(() => {
    let disposed = false;
    let subscription: { dispose(): void } | null = null;
    setRequests([]);
    if (!service) return () => undefined;
    void reload();
    subscription = service.onDidChange((change) => {
      if (!disposed && change.sessionId === sessionId && change.taskId === task.taskId) void reload();
    });
    return () => {
      disposed = true;
      subscription?.dispose();
    };
  }, [reload, service, sessionId, task.taskId]);

  const send = async (request: CollabInboxRequestView) => {
    if (!service || busy) return;
    setBusy(request.requestId);
    try {
      const result = await service.send({ requestId: request.requestId, sessionId, task });
      if (!result.ok) toast(result.message, { variant: "warning" });
      await reload();
    } catch {
      toast("The request could not be sent.", { variant: "warning" });
    } finally {
      setBusy(null);
    }
  };

  const dismiss = async (request: CollabInboxRequestView) => {
    if (!service || busy) return;
    setBusy(request.requestId);
    try {
      const result = await service.dismiss({ requestId: request.requestId, sessionId, task });
      if (!result.ok) toast(result.message, { variant: "warning" });
      await reload();
    } catch {
      toast("The request could not be dismissed.", { variant: "warning" });
    } finally {
      setBusy(null);
    }
  };

  if (!service || requests.length === 0) return null;
  return (
    <section className="mx-auto mb-2 w-full max-w-[var(--conversation-max-width,960px)] rounded-lg border border-border bg-card p-3" data-testid="collab-inbox">
      <h2 className="mb-2 text-ui-sm font-semibold text-foreground">Held guest requests</h2>
      <p className="mb-2 text-ui-sm text-foreground-subtle">
        Guest text is untrusted. Send runs it under this task's current permission mode; Dismiss deletes its held files.
      </p>
      <ul className="flex flex-col gap-2">
        {requests.map((request) => (
          <li key={request.requestId} className="rounded-md border border-border p-2" data-testid="collab-inbox-request">
            <div className="text-ui-sm font-medium text-foreground">
              {request.guest}
              {request.status === "sending" ? " · sending" : ""}
            </div>
            <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground">{request.text}</p>
            {request.files.length > 0 ? (
              <ul className="mt-1 flex flex-col gap-0.5 text-ui-sm text-foreground-subtle">
                {request.files.map((file) => (
                  <li key={file.fileId}>
                    {file.name} · {fileSize(file.bytes)} · {file.mediaType}
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="mt-2 flex gap-2">
              <Button
                size="sm"
                disabled={busy !== null || request.status === "sending"}
                onClick={() => void send(request)}
                data-testid="collab-inbox-send"
              >
                Send
              </Button>
              <Button
                size="sm"
                variant="outline"
                disabled={busy !== null || request.status === "sending"}
                onClick={() => void dismiss(request)}
                data-testid="collab-inbox-dismiss"
              >
                Dismiss
              </Button>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}
