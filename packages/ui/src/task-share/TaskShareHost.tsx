/* eslint-disable max-lines -- the window host keeps the relay answers and the read-only projection worker together. */
// The window's side of read-only task links (specs/task-share-read-only-link-row3152.md): Main owns
// the listener; this window answers only for the exact task it created the link for. It holds a
// conversation lease routed by workspace identity and task id, builds the redacted projection, and
// reads attachments through its own workspace transport. Mounted once per main window; renders
// nothing visible.
import { useEffect, useMemo, useRef, useState } from "react";
import {
  TASK_SHARE_CHUNK_BYTES,
  taskShareSnapshotSchema,
  isRemoteWorkspaceIdentity,
  type TaskShareReadRequest,
  type TaskShareReadResult,
} from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import {
  useAgentManagerData,
  useAgentManagerProjects,
} from "@/agent-manager/useAgentManagerData.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

const SNAPSHOT_TIMEOUT_MS = 15_000;

type Report = (result: TaskShareReadResult) => void;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

function scopeKeyOf(scope: { workspace: string; remote: boolean; taskId: string; remoteSessionId?: string }): string {
  return `${scope.remote ? "remote" : "local"}\u0000${scope.workspace}\u0000${scope.taskId}\u0000${scope.remoteSessionId ?? ""}`;
}

function TaskShareUnavailable({
  request,
  report,
  onDone,
}: {
  request: TaskShareReadRequest;
  report: Report;
  onDone: (requestId: string) => void;
}) {
  useEffect(() => {
    report({
      requestId: request.requestId,
      outcome: "unavailable",
      message: "This task is not open on this Mac.",
    });
    onDone(request.requestId);
  }, [onDone, report, request.requestId]);
  return null;
}

export function TaskShareAnswer({
  request,
  title,
  report,
  onDone,
}: {
  request: TaskShareReadRequest;
  title: string;
  report: Report;
  onDone: (requestId: string) => void;
}) {
  const { layer, rowsRange, attachmentReadRange } = useV4Conversation();
  const latest = useRef({ request, title, report, onDone });
  latest.current = { request, title, report, onDone };

  useEffect(() => {
    const lease = layer.acquire(request.scope.taskId);
    let settled = false;
    let reading = false;
    const abort = new AbortController();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = (result: Omit<TaskShareReadResult, "requestId">) => {
      if (settled) return;
      settled = true;
      abort.abort();
      if (timer !== null) clearTimeout(timer);
      latest.current.report({ requestId: request.requestId, ...result });
      latest.current.onDone(request.requestId);
    };
    const handle = (snapshot: ConversationSnapshot | null | undefined) => {
      if (settled || reading || !snapshot || snapshot.sessionId !== request.scope.taskId) return;
      if (!rowsRange) { finish({ outcome: "unavailable" }); return; }
      reading = true;
      void rowsRange({ sessionId: request.scope.taskId, limit: 1, sharePage: { ...(request.cursor ? { cursor: request.cursor } : {}) } })
        .then(async (result) => {
          if (settled) return;
          const page = taskShareSnapshotSchema.parse(result.sharePage);
          if (page.taskId !== request.scope.taskId) throw new Error("Task identity changed.");
          if (request.kind === "snapshot") { finish({ outcome: "done", snapshot: page }); return; }
          const descriptor = page.attachments.find((a) => a.id === request.attachmentId);
          const match = /^r([0-9]+)-([0-9]+)$/u.exec(request.attachmentId);
          if (!descriptor || !match || descriptor.available === false || typeof descriptor.bytes !== "number") {
            finish({ outcome: "unavailable" });
            return;
          }
          // Resolve only exact row/entity/index through the Host; the renderer never gains path authority.
          const resolved = result.shareAttachmentTargets?.find((a) => a.id === request.attachmentId);
          if (!resolved) { finish({ outcome: "unavailable" }); return; }
          const answer = await attachmentReadRange({ signal: abort.signal, readOnlyShare: true,
            sessionId: request.scope.taskId, ref: resolved.ref, attachmentIndex: resolved.attachmentIndex,
            target: resolved.target, offset: request.offset ?? 0,
            limit: TASK_SHARE_CHUNK_BYTES, ...(request.binding ? { binding: request.binding } : {}) });
          if (settled) return;
          // The Host page fence also rejects a revision/epoch change during the byte read.
          await rowsRange({ sessionId: request.scope.taskId, limit: 1, sharePage: { cursor: page.cursor } });
          if (answer.bytes.byteLength > TASK_SHARE_CHUNK_BYTES || answer.totalBytes !== descriptor.bytes || !answer.binding) throw new Error("Attachment changed.");
          finish({ outcome: "done", bytesBase64: toBase64(answer.bytes), mime: answer.mediaType,
            fileName: descriptor.fileName, totalBytes: answer.totalBytes, binding: answer.binding, nextOffset: answer.nextOffset });
        }).catch(() => finish({ outcome: "unavailable", message: "The task changed or could not be read. Restart the transcript." }));
      return;
    };
    const attempt = () => handle(lease.store.getState().snapshot);
    const unsubscribe = lease.store.subscribe(attempt);
    timer = setTimeout(
      () => finish({ outcome: "unavailable", message: "The task is not open on this Mac." }),
      SNAPSHOT_TIMEOUT_MS,
    );
    attempt();
    return () => {
      settled = true;
      abort.abort();
      if (timer !== null) clearTimeout(timer);
      unsubscribe();
      lease.release();
    };
    // The request object is stable while it is in the host's list.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attachmentReadRange, rowsRange, layer, request.requestId]);

  return null;
}

export function TaskShareHost() {
  const platform = useOptionalPlatform();
  const { intl } = useOrvletIntl();
  const projects = useAgentManagerProjects(intl.formatMessage({ id: "chat.empty.noProject" }));
  const { groups } = useAgentManagerData(projects);
  const [requests, setRequests] = useState<TaskShareReadRequest[]>([]);
  const report = useMemo<Report | null>(() => {
    const send = platform?.reportTaskShareReadResult;
    return send ? (result) => send(result) : null;
  }, [platform]);

  const entries = useMemo(() => {
    const map = new Map<
      string,
      { title: string; workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string }
    >();
    for (const group of groups) {
      for (const entry of group.entries) {
        const remote =
          Boolean(entry.remoteSessionId) ||
          isRemoteWorkspaceIdentity(entry.workspaceIdentity ?? "");
        const key = scopeKeyOf({
          workspace: entry.workspaceIdentity?.trim() || entry.workspacePath,
          remote,
          taskId: entry.taskId,
          ...(entry.remoteSessionId ? { remoteSessionId: entry.remoteSessionId } : {}),
        });
        if (!map.has(key)) {
          map.set(key, {
            title: entry.title || "Task",
            workspacePath: entry.workspacePath,
            ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
            ...(entry.remoteSessionId ? { remoteSessionId: entry.remoteSessionId } : {}),
          });
        }
      }
    }
    return map;
  }, [groups]);

  useEffect(() => {
    const subscribe = platform?.onTaskShareReadRequest;
    if (!subscribe) return;
    return subscribe((request) => {
      setRequests((current) =>
        current.some((item) => item.requestId === request.requestId)
          ? current
          : [...current, request],
      );
    });
  }, [platform]);

  const onDone = useMemo(
    () => (requestId: string) => {
      setRequests((current) => current.filter((item) => item.requestId !== requestId));
    },
    [],
  );

  return (
    <>
      {requests.map((request) => {
        const entry = entries.get(scopeKeyOf(request.scope));
        if (!report) return null;
        if (!entry)
          return (
            <TaskShareUnavailable
              key={request.requestId}
              request={request}
              report={report}
              onDone={onDone}
            />
          );
        return (
          <V4PaneConversationProvider
            key={request.requestId}
            scope={{
              workspacePath: entry.workspacePath,
              ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
              ...(entry.remoteSessionId ? { remoteSessionId: entry.remoteSessionId } : {}),
            }}
          >
            <TaskShareAnswer
              request={request}
              title={entry.title}
              report={report}
              onDone={onDone}
            />
          </V4PaneConversationProvider>
        );
      })}
    </>
  );
}
