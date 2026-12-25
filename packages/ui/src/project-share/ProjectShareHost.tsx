// The window's side of member-scoped shared projects (specs/project-share-members-row1478.md,
// "Ownership and event order"). It mirrors Main's state, and in the window that shares a project it
// keeps one conversation lease per shared task, reports each redacted projection, and carries out
// member requests after re-checking scope and role: messages with the same sendText command as
// /collab (untrusted, turn-scoped private-memory tool denylist), branches with forkAssistant (memory
// then turned off for the branch), and file reads/writes through the Local Host's file service.
import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectShareRequest, ProjectShareResult } from "@orvlet/shared";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { decideCollabPrompt, projectCollabTaskView } from "@/collab/collabProjection.js";
import { resolveLatestForkTarget } from "@/lib/taskQuickActionEvents.js";
import type { RemoteFormat } from "@/remote-control/remoteControlProjection.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";
import { decideProjectShareAccess, isProjectSharePolicyRequest, projectShareAbsolutePath } from "@/project-share/projectShareDecisions.js";
import { ProjectShareDialog } from "@/project-share/ProjectShareDialog.js";
import { useProjectShareStore } from "@/project-share/projectShareStore.js";

const THROTTLE_MS = 250;
const SNAPSHOT_TIMEOUT_MS = 15_000;
const ACCEPTED = new Set(["accepted", "duplicate", "noop"]);

type Result = Omit<ProjectShareResult, "requestId">;

function TaskWatcher({ sessionId, taskId, title }: { sessionId: string; taskId: string; title: string }) {
  const platform = useOptionalPlatform();
  const { layer } = useV4Conversation();
  const { intl } = useOrvletIntl();
  const format = useMemo<RemoteFormat>(() => (descriptor, values) => intl.formatMessage(descriptor, values), [intl]);
  const latest = useRef({ title, format, publish: platform?.publishProjectShareTask });
  latest.current = { title, format, publish: platform?.publishProjectShareTask };
  useEffect(() => {
    const lease = layer.acquire(taskId);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastSent = "";
    const send = () => {
      timer = null;
      const snapshot = lease.store.getState().snapshot;
      if (!snapshot || snapshot.sessionId !== taskId) return;
      const view = projectCollabTaskView(snapshot, latest.current.title, latest.current.format);
      const serialized = JSON.stringify(view);
      if (serialized === lastSent) return;
      lastSent = serialized;
      latest.current.publish?.({ sessionId, taskId, view });
    };
    const schedule = () => {
      if (timer === null) timer = setTimeout(send, THROTTLE_MS);
    };
    const unsubscribe = lease.store.subscribe(schedule);
    schedule();
    const unavailable = setTimeout(() => {
      if (!lastSent) latest.current.publish?.({ sessionId, taskId, view: null });
    }, SNAPSHOT_TIMEOUT_MS);
    return () => {
      if (timer !== null) clearTimeout(timer);
      clearTimeout(unavailable);
      unsubscribe();
      lease.release();
    };
  }, [layer, sessionId, taskId]);
  return null;
}

/** Waits for the leased task's snapshot, then runs `act` once. */
function useSnapshotOnce(taskId: string, act: (snapshot: ConversationSnapshot) => void, fail: (result: Result) => void) {
  const { layer } = useV4Conversation();
  const latest = useRef({ act, fail });
  latest.current = { act, fail };
  useEffect(() => {
    const lease = layer.acquire(taskId);
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      latest.current.fail({ outcome: "failed", message: "The conversation could not be read." });
    }, SNAPSHOT_TIMEOUT_MS);
    const handle = () => {
      const snapshot = lease.store.getState().snapshot;
      if (settled || !snapshot || snapshot.sessionId !== taskId) return;
      settled = true;
      clearTimeout(timer);
      unsubscribe?.();
      unsubscribe = null;
      latest.current.act(snapshot);
    };
    unsubscribe = lease.store.subscribe(handle);
    handle();
    return () => {
      clearTimeout(timer);
      unsubscribe?.();
      lease.release();
    };
  }, [layer, taskId]);
}

function MessageWorker({ request, onDone }: { request: Extract<ProjectShareRequest, { kind: "message" }>; onDone: (result: Result) => void }) {
  const { sendCommand } = useV4Conversation();
  useSnapshotOnce(
    request.taskId,
    (snapshot) => {
      const access = decideProjectShareAccess(request, useProjectShareStore.getState().state);
      if (!access.ok) {
        onDone({ outcome: access.outcome, message: access.message });
        return;
      }
      // The knowledge boundary: memory off, untrusted text, private-memory tools disallowed.
      const decision = decideCollabPrompt(
        request.text,
        snapshot,
        { sessionId: request.sessionId, allowPrompts: access.role !== "read" },
        request.sessionId,
        request.member,
        undefined,
        "projectShare",
      );
      if (decision.kind !== "send") {
        onDone({ outcome: decision.kind, message: decision.message });
        return;
      }
      const envelope = createCommandEnvelope({
        type: "sendText",
        sessionId: request.taskId,
        // A bound member's run is admitted against that person's role and run budgets by the agent's
        // CommandInbox, which asks the Local Host policy owner (specs/role-budget-administration.md).
        payload: {
          text: decision.text,
          toolDisallowlist: decision.toolDisallowlist,
          turnOrigin: "remote-bridge",
          ...(access.personId ? { runPrincipal: { personId: access.personId } } : {}),
        },
      });
      pendingCommandRegistry.record(envelope);
      void sendCommand(envelope)
        .then((ack) => {
          pendingCommandRegistry.applyAck(envelope, ack);
          if (ACCEPTED.has(ack.status)) onDone({ outcome: "done" });
          // A policy refusal says why (role or budget), from the policy owner's message.
          else if (ack.reasonCode?.startsWith("policy.")) onDone({ outcome: "refused", message: (ack.message ?? "The run policy refused this message.").slice(0, 300) });
          else onDone({ outcome: "failed", message: "The host's Mac could not send it now." });
        })
        .catch(() => onDone({ outcome: "failed", message: "The host's Mac could not send it now." }));
    },
    onDone,
  );
  return null;
}

function BranchWorker({ request, onDone }: { request: Extract<ProjectShareRequest, { kind: "branch" }>; onDone: (result: Result) => void }) {
  const { sendCommand } = useV4Conversation();
  useSnapshotOnce(
    request.taskId,
    (snapshot) => {
      const access = decideProjectShareAccess(request, useProjectShareStore.getState().state);
      if (!access.ok) {
        onDone({ outcome: access.outcome, message: access.message });
        return;
      }
      const target = resolveLatestForkTarget(snapshot.rows.window as never);
      if (!target) {
        onDone({ outcome: "refused", message: "This conversation has no finished answer to branch from yet." });
        return;
      }
      const envelope = createCommandEnvelope({
        type: "forkAssistant",
        sessionId: request.taskId,
        payload: { target },
        baseRevision: snapshot.revision,
        baseLogEpoch: snapshot.logEpoch,
      });
      pendingCommandRegistry.record(envelope);
      void sendCommand(envelope)
        .then(async (ack) => {
          pendingCommandRegistry.applyAck(envelope, ack);
          if (!ACCEPTED.has(ack.status) || ack.result?.type !== "forkAssistant") {
            onDone({ outcome: "failed", message: "The conversation could not be branched now." });
            return;
          }
          const branchId = ack.result.sessionId;
          // A fork starts with memory as Settings has it; a member's branch keeps the boundary.
          const memoryOff = createCommandEnvelope({ type: "setTaskMemory", sessionId: branchId, payload: { enabled: false } });
          pendingCommandRegistry.record(memoryOff);
          await sendCommand(memoryOff)
            .then((memoryAck) => pendingCommandRegistry.applyAck(memoryOff, memoryAck))
            .catch((error: unknown) => logger.warn("[project-share] branch memory off failed", { error: String(error) }));
          const title = (snapshot as { meta?: { title?: unknown } }).meta?.title;
          onDone({ outcome: "done", taskId: branchId, title: `Branch by ${request.member}: ${typeof title === "string" && title ? title : "conversation"}`.slice(0, 200) });
        })
        .catch(() => onDone({ outcome: "failed", message: "The conversation could not be branched now." }));
    },
    onDone,
  );
  return null;
}

function FileWorker({
  request,
  root,
  onDone,
}: {
  request: Extract<ProjectShareRequest, { kind: "readFile" | "writeFile" }>;
  root: string;
  onDone: (result: Result) => void;
}) {
  const fileService = useOptionalBaseWorkspaceServices()?.fileService ?? null;
  const latest = useRef(onDone);
  latest.current = onDone;
  useEffect(() => {
    const done = (result: Result) => latest.current(result);
    const access = decideProjectShareAccess(request, useProjectShareStore.getState().state);
    const path = access.ok && access.file ? projectShareAbsolutePath(root, access.file.path) : null;
    if (!access.ok || !path || !fileService) {
      done(access.ok ? { outcome: "failed", message: "The file could not be read." } : { outcome: access.outcome, message: access.message });
      return;
    }
    const run = async () => {
      if (request.kind === "readFile") {
        const read = await fileService.readWorkspaceTextFile({ workspaceRoot: root, path });
        if (read.status === "ok") return done({ outcome: "done", content: read.content, sha256: read.version.sha256 });
        return done({ outcome: read.status === "missing" ? "missing" : "failed", message: read.message.slice(0, 300) });
      }
      const written = await fileService.writeWorkspaceTextFile({ workspaceRoot: root, path, content: request.content, expectedSha256: request.expectedSha256 });
      if (written.status === "saved") return done({ outcome: "done", sha256: written.version.sha256 });
      if (written.status === "conflict") return done({ outcome: "conflict", sha256: written.current?.version.sha256 ?? null });
      return done({ outcome: "refused", message: written.message.slice(0, 300) });
    };
    void run().catch((error: unknown) => {
      logger.warn("[project-share] file request failed", { error: String(error) });
      done({ outcome: "failed", message: "The file could not be read or saved." });
    });
  }, [fileService, request, root]);
  return null;
}

/** A bound member's policy view, request or decision, answered by the Local Host policy owner. */
function PolicyWorker({ request, onDone }: { request: Extract<ProjectShareRequest, { kind: "policyView" | "policyRequest" | "policyDecide" | "policyWithdraw" }>; onDone: (result: Result) => void }) {
  const roleBudget = useOptionalBaseWorkspaceServices()?.roleBudgetService ?? null;
  const latest = useRef(onDone);
  latest.current = onDone;
  useEffect(() => {
    const done = (result: Result) => latest.current(result);
    const access = decideProjectShareAccess(request, useProjectShareStore.getState().state);
    if (!access.ok || !access.personId || !roleBudget) {
      done(access.ok ? { outcome: "failed", message: "Roles are not available on this Mac." } : { outcome: access.outcome, message: access.message });
      return;
    }
    const personId = access.personId;
    const run = async (): Promise<Result> => {
      let outcome;
      switch (request.kind) {
        case "policyRequest":
          outcome = await roleBudget.memberRequestAccess({ personId, scope: request.scope, role: request.role });
          break;
        case "policyDecide":
          outcome = await roleBudget.memberDecideRequest({ personId, requestId: request.policyRequestId, approve: request.approve });
          break;
        case "policyWithdraw":
          outcome = await roleBudget.memberWithdrawRequest({ personId, requestId: request.policyRequestId });
          break;
      }
      if (outcome?.outcome === "denied") return { outcome: "refused", message: outcome.reason.slice(0, 300) };
      const view = await roleBudget.memberView({ personId });
      return { outcome: "done", policy: view as unknown as Record<string, unknown> };
    };
    void run().then(done, (error: unknown) => {
      logger.warn("[project-share] policy request failed", { error: String(error) });
      done({ outcome: "failed", message: "The roles of this Mac could not be read." });
    });
  }, [request, roleBudget]);
  return null;
}

export function ProjectShareHost() {
  const platform = useOptionalPlatform();
  const state = useProjectShareStore((store) => store.state);
  const scope = useProjectShareStore((store) => store.scope);
  const dialog = useProjectShareStore((store) => store.dialog);
  const [requests, setRequests] = useState<ProjectShareRequest[]>([]);

  useEffect(() => {
    if (!platform?.getProjectShareState) return;
    let disposed = false;
    const { setState } = useProjectShareStore.getState();
    void platform
      .getProjectShareState()
      .then((initial) => {
        if (!disposed) setState(initial);
      })
      .catch((error: unknown) => logger.warn("[project-share] state read failed", error));
    const disposers = [
      platform.onProjectShareStateChanged?.((next) => setState(next)),
      platform.onProjectShareRequest?.((request) => setRequests((current) => [...current, request])),
    ];
    return () => {
      disposed = true;
      for (const dispose of disposers) dispose?.();
    };
  }, [platform]);

  const session = state?.session ?? null;
  const key = scope ? scope.workspaceIdentity?.trim() || scope.workspacePath : null;
  const shared = session?.ownedHere && scope && key === session.workspaceKey ? { session, scope } : null;

  // Requests this window cannot carry out are answered at once.
  useEffect(() => {
    for (const request of requests) {
      if (shared && request.sessionId === shared.session.sessionId) continue;
      platform?.reportProjectShareResult?.({ requestId: request.requestId, outcome: "stale", message: "This project share ended." });
      setRequests((current) => current.filter((item) => item.requestId !== request.requestId));
    }
  }, [platform, requests, shared]);

  const finish = (request: ProjectShareRequest, result: Result) => {
    platform?.reportProjectShareResult?.({ requestId: request.requestId, ...result });
    setRequests((current) => current.filter((item) => item.requestId !== request.requestId));
  };

  return (
    <>
      {shared ? (
        <V4PaneConversationProvider
          scope={{
            workspacePath: shared.scope.workspacePath,
            ...(shared.scope.workspaceIdentity ? { workspaceIdentity: shared.scope.workspaceIdentity } : {}),
          }}
        >
          {shared.session.tasks.map((task) => (
            <TaskWatcher key={task.id} sessionId={shared.session.sessionId} taskId={task.id} title={task.title} />
          ))}
          {requests
            .filter((request) => request.sessionId === shared.session.sessionId)
            .map((request) =>
              request.kind === "message" ? (
                <MessageWorker key={request.requestId} request={request} onDone={(result) => finish(request, result)} />
              ) : request.kind === "branch" ? (
                <BranchWorker key={request.requestId} request={request} onDone={(result) => finish(request, result)} />
              ) : isProjectSharePolicyRequest(request) ? (
                <PolicyWorker key={request.requestId} request={request} onDone={(result) => finish(request, result)} />
              ) : (
                <FileWorker key={request.requestId} request={request} root={shared.scope.workspacePath} onDone={(result) => finish(request, result)} />
              ),
            )}
        </V4PaneConversationProvider>
      ) : null}
      {dialog ? <ProjectShareDialog target={dialog} /> : null}
    </>
  );
}
