// The window's side of live session sharing (specs/collab.md, "Ownership"). It mirrors Main's state
// into the collab store and, in the window that shares a task, keeps a conversation lease on it,
// reports its redacted projection and carries out guest prompts after re-checking the grant and the
// live task, with the same sendText command the Agent Manager sends. Renders the dialog when open.
import { useEffect, useMemo, useRef, useState } from "react";
import type { CollabGuestPrompt, CollabGuestPromptResult } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { CollabDialog } from "@/collab/CollabDialog.js";
import { CollabInboxOwner } from "@/collab/CollabInboxOwner.js";
import { collabTaskMemoryOn, decideCollabPrompt, projectCollabTaskView } from "@/collab/collabProjection.js";
import { useCollabStore, type CollabTaskScope } from "@/collab/collabStore.js";
import { useCollabCoeditStore } from "@/collab/coedit/collabCoeditStore.js";
import type { RemoteFormat } from "@/remote-control/remoteControlProjection.js";
import { createCommandEnvelope } from "@/v4/commandFactory.js";
import { pendingCommandRegistry } from "@/v4/pendingCommandRegistry.js";
import { useV4Conversation, V4PaneConversationProvider } from "@/v4/V4ConversationContext.js";

const THROTTLE_MS = 250;
const SNAPSHOT_TIMEOUT_MS = 15_000;

function CollabTaskWatcher({ sessionId, taskId, title }: { sessionId: string; taskId: string; title: string }) {
  const platform = useOptionalPlatform();
  const { layer } = useV4Conversation();
  const { intl } = useOrvletIntl();
  const format = useMemo<RemoteFormat>(() => (descriptor, values) => intl.formatMessage(descriptor, values), [intl]);
  const latest = useRef({ title, format, publish: platform?.publishCollabTask });
  latest.current = { title, format, publish: platform?.publishCollabTask };

  useEffect(() => {
    const lease = layer.acquire(taskId);
    let timer: ReturnType<typeof setTimeout> | null = null;
    let lastSent = "";
    const send = () => {
      timer = null;
      const snapshot = lease.store.getState().snapshot;
      if (!snapshot || snapshot.sessionId !== taskId) return;
      const config = (snapshot as { config?: { taskMemory?: unknown } }).config;
      useCollabStore.getState().setTaskMemoryOn(config?.taskMemory ? collabTaskMemoryOn(snapshot) : null);
      const view = projectCollabTaskView(snapshot, latest.current.title, latest.current.format);
      const serialized = JSON.stringify(view);
      if (serialized === lastSent) return;
      lastSent = serialized;
      latest.current.publish?.({ sessionId, view });
    };
    const schedule = () => {
      if (timer === null) timer = setTimeout(send, THROTTLE_MS);
    };
    const unsubscribe = lease.store.subscribe(schedule);
    schedule();
    const unavailable = setTimeout(() => {
      if (!lastSent) latest.current.publish?.({ sessionId, view: null });
    }, SNAPSHOT_TIMEOUT_MS);
    return () => {
      if (timer !== null) clearTimeout(timer);
      clearTimeout(unavailable);
      unsubscribe();
      lease.release();
      useCollabStore.getState().setTaskMemoryOn(null);
    };
  }, [layer, sessionId, taskId]);

  return null;
}

/** "Turn off memory for this task" from the dialog: the existing setTaskMemory command (row 1477). */
function CollabMemoryOffWorker({ taskId }: { taskId: string }) {
  const { sendCommand } = useV4Conversation();
  const request = useCollabStore((store) => store.memoryOffRequest);
  const handled = useRef(request);
  useEffect(() => {
    if (request === handled.current) return;
    handled.current = request;
    const envelope = createCommandEnvelope({ type: "setTaskMemory", sessionId: taskId, payload: { enabled: false } });
    pendingCommandRegistry.record(envelope);
    void sendCommand(envelope)
      .then((ack) => {
        pendingCommandRegistry.applyAck(envelope, ack);
        if (ack.status !== "accepted" && ack.status !== "noop" && ack.status !== "duplicate") {
          logger.warn("[collab] turning task memory off was rejected", { status: ack.status, reasonCode: ack.reasonCode });
        }
      })
      .catch((error: unknown) => logger.warn("[collab] turning task memory off failed", { error: String(error) }));
  }, [request, sendCommand, taskId]);
  return null;
}

function CollabPromptWorker({
  prompt,
  onDone,
}: {
  prompt: CollabGuestPrompt;
  onDone: (result: Omit<CollabGuestPromptResult, "actionId">) => void;
}) {
  const { layer, sendCommand } = useV4Conversation();
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;

  useEffect(() => {
    const lease = layer.acquire(prompt.taskId);
    let settled = false;
    let unsubscribe: (() => void) | null = null;
    const finish = (result: Omit<CollabGuestPromptResult, "actionId">) => {
      if (settled) return;
      settled = true;
      onDoneRef.current(result);
    };
    const timer = setTimeout(() => finish({ outcome: "failed", message: "The task could not be read." }), SNAPSHOT_TIMEOUT_MS);
    const handleSnapshot = () => {
      const snapshot = lease.store.getState().snapshot;
      if (settled || !snapshot || snapshot.sessionId !== prompt.taskId) return;
      clearTimeout(timer);
      unsubscribe?.();
      unsubscribe = null;
      // This guest's grant as this window last heard it from Main, checked again against the live task.
      const session = useCollabStore.getState().state?.session ?? null;
      const guest = session?.guests.find((candidate) => candidate.id === prompt.guestId);
      const decision = decideCollabPrompt(
        prompt.text,
        snapshot,
        session ? { sessionId: session.sessionId, allowPrompts: guest?.allowPrompts === true } : null,
        prompt.sessionId,
        prompt.guest,
        prompt.attachment,
      );
      if (decision.kind !== "send") {
        finish({ outcome: decision.kind, message: decision.message });
        return;
      }
      // Turn-scoped: the guest's turn cannot read the host's memory or other conversations (row 1477).
      const envelope = createCommandEnvelope({
        type: "sendText",
        sessionId: prompt.taskId,
        payload: { text: decision.text, toolDisallowlist: decision.toolDisallowlist, turnOrigin: "remote-bridge" },
      });
      pendingCommandRegistry.record(envelope);
      void sendCommand(envelope)
        .then((ack) => {
          pendingCommandRegistry.applyAck(envelope, ack);
          const accepted = ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop";
          if (!accepted) logger.warn("[collab] guest prompt rejected", { status: ack.status, reasonCode: ack.reasonCode });
          finish(accepted ? { outcome: "done" } : { outcome: "failed", message: "The host's Mac could not send it now." });
        })
        .catch((error: unknown) => {
          logger.warn("[collab] guest prompt failed", { error: String(error) });
          finish({ outcome: "failed", message: "The host's Mac could not send it now." });
        });
    };
    unsubscribe = lease.store.subscribe(handleSnapshot);
    handleSnapshot();
    return () => {
      clearTimeout(timer);
      unsubscribe?.();
      lease.release();
    };
  }, [layer, prompt, sendCommand]);

  return null;
}

function scopeProps(scope: CollabTaskScope) {
  return {
    workspacePath: scope.workspacePath,
    ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
    ...(scope.remoteSessionId ? { remoteSessionId: scope.remoteSessionId } : {}),
  };
}

export function CollabHost() {
  const platform = useOptionalPlatform();
  const state = useCollabStore((store) => store.state);
  const scope = useCollabStore((store) => store.scope);
  const dialog = useCollabStore((store) => store.dialog);
  const [prompts, setPrompts] = useState<CollabGuestPrompt[]>([]);

  useEffect(() => {
    if (!platform?.getCollabState) return;
    let disposed = false;
    const { setState } = useCollabStore.getState();
    void platform
      .getCollabState()
      .then((initial) => {
        if (!disposed) setState(initial);
      })
      .catch((error: unknown) => logger.warn("[collab] state read failed", error));
    const disposers = [
      platform.onCollabStateChanged?.((next) => setState(next)),
      platform.onCollabGuestPrompt?.((prompt) => setPrompts((current) => [...current, prompt])),
      // The guest's co-editing messages go to this window's co-edited file (specs/collab-coediting.md).
      platform.onCollabDocFromGuest?.((payload) => {
        const store = useCollabCoeditStore.getState();
        (store.active?.session ?? store.starting)?.receive(payload);
      }),
    ];
    return () => {
      disposed = true;
      for (const dispose of disposers) dispose?.();
    };
  }, [platform]);

  const session = state?.session ?? null;
  const shared = session?.ownedHere && scope && scope.taskId === session.taskId ? { session, scope } : null;

  // Prompts this window cannot carry out are answered at once.
  useEffect(() => {
    for (const prompt of prompts) {
      if (shared && prompt.sessionId === shared.session.sessionId) continue;
      platform?.reportCollabGuestPromptResult?.({ actionId: prompt.actionId, outcome: "stale", message: "This sharing session ended." });
      setPrompts((current) => current.filter((item) => item.actionId !== prompt.actionId));
    }
  }, [platform, prompts, shared]);

  // Main closed the co-edited document (sharing ended, the guest left or was removed): end this side.
  useEffect(() => {
    const active = useCollabCoeditStore.getState().active;
    if (!active) return;
    const open = session?.ownedHere && session.sessionId === active.session.sessionId ? session.doc : null;
    if (open?.docId !== active.session.docId) {
      active.session.endedByMain(session ? (session.docEnded ?? "The guest left the session.") : (state?.endedReason ?? "The host stopped sharing."));
    }
  }, [session, state?.endedReason]);

  // A guest who left or was removed loses its cursor and waiting requests in the co-edited file.
  const guestIds = session?.ownedHere ? session.guests.map((guest) => guest.id).join("\n") : null;
  useEffect(() => {
    if (guestIds === null) return;
    useCollabCoeditStore.getState().active?.session.retainGuests(guestIds ? guestIds.split("\n") : []);
  }, [guestIds]);

  // A shared task whose scope this window lost cannot be read here.
  useEffect(() => {
    if (session?.ownedHere && (!scope || scope.taskId !== session.taskId)) {
      platform?.publishCollabTask?.({ sessionId: session.sessionId, view: null });
    }
  }, [platform, scope, session]);

  const onPromptDone = (prompt: CollabGuestPrompt, result: Omit<CollabGuestPromptResult, "actionId">) => {
    platform?.reportCollabGuestPromptResult?.({ actionId: prompt.actionId, ...result });
    setPrompts((current) => current.filter((item) => item.actionId !== prompt.actionId));
  };

  return (
    <>
      {shared ? (
        <V4PaneConversationProvider scope={scopeProps(shared.scope)}>
          <CollabTaskWatcher sessionId={shared.session.sessionId} taskId={shared.session.taskId} title={shared.session.title} />
          <CollabMemoryOffWorker taskId={shared.session.taskId} />
          {prompts
            .filter((prompt) => prompt.sessionId === shared.session.sessionId)
            .map((prompt) => (
              <CollabPromptWorker key={prompt.actionId} prompt={prompt} onDone={(result) => onPromptDone(prompt, result)} />
            ))}
        </V4PaneConversationProvider>
      ) : null}
      <CollabInboxOwner />
      {dialog ? <CollabDialog target={dialog} /> : null}
    </>
  );
}
