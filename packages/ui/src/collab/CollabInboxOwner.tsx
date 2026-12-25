// The sharing window's relay for the guest question inbox (specs/collab-guest-inbox-row3155.md).
// Main transports one upload; this component re-checks the session and task scope, calls the
// workspace Local Host inbox owner, reports the result and ends the owner's held records when the
// share ends. It renders nothing and owns no task state.
import type { IPromptAttachmentTransferService } from "@orvlet/services/prompt-attachment-transfer/promptAttachmentTransfer";
import { stageCollabInboxUpload } from "./collabInboxTransfer.js";
import { useEffect, useRef } from "react";
import type { CollabInboxCancel, CollabInboxHoldResult, CollabInboxUpload, CollabState } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useCollabStore, type CollabTaskScope } from "@/collab/collabStore.js";
import { resolveCollabInboxService, type CollabInboxUiService } from "@/collab/collabInboxService.js";

export interface CollabInboxPlatform {
  onCollabInboxUpload?(handler: (upload: CollabInboxUpload) => void): () => void;
  onCollabInboxCancel?(handler: (cancel: CollabInboxCancel) => void): () => void;
  reportCollabInboxResult?(result: CollabInboxHoldResult): void;
}

export interface CollabInboxBridgeProps {
  session: CollabState["session"] | null;
  scope: CollabTaskScope | null;
  service: CollabInboxUiService | null;
  platform: CollabInboxPlatform | null;
  transfer?: IPromptAttachmentTransferService;
}

function resultFor(admission: { ok: true } | { ok: false; code: string; message: string }, requestId: string): CollabInboxHoldResult {
  if (admission.ok) return { requestId, outcome: "held" };
  return {
    requestId,
    outcome: admission.code === "stale" ? "stale" : "failed",
    code: admission.code as CollabInboxHoldResult["code"],
    message: admission.message,
  };
}

export function CollabInboxBridge({ session, scope, service, platform, transfer }: CollabInboxBridgeProps) {
  const current = useRef({ session, scope, service, platform, transfer });
  current.current = { session, scope, service, platform, transfer };
  const cancelled = useRef(new Set<string>());
  const pending = useRef(new Map<string, { abort: AbortController; task: CollabTaskScope; service: CollabInboxUiService }>());
  const active = useRef<{ sessionId: string; scope: CollabTaskScope; service: CollabInboxUiService | null } | null>(null);

  useEffect(() => {
    const api = current.current.platform;
    if (!api?.onCollabInboxUpload) return () => undefined;
    const handleUpload = async (upload: CollabInboxUpload) => {
      const state = current.current;
      const sessionNow = state.session;
      const task = state.scope;
      const owned =
        sessionNow?.ownedHere === true &&
        sessionNow.sessionId === upload.sessionId &&
        sessionNow.taskId === upload.taskId &&
        task?.taskId === upload.taskId;
      if (!owned || !state.service || !task) {
        state.platform?.reportCollabInboxResult?.({
          requestId: upload.requestId,
          outcome: owned ? "failed" : "stale",
          message: owned ? "This Host cannot hold the request." : "This sharing session ended.",
        });
        return;
      }
      const key = `${upload.sessionId}\u0000${upload.requestId}`;
      if (pending.current.has(key)) return;
      const abort = new AbortController();
      pending.current.set(key, { abort, task, service: state.service });
      if (cancelled.current.has(key)) abort.abort();
      const run = (async () => {
        let staged: Awaited<ReturnType<typeof stageCollabInboxUpload>> | undefined;
        try {
          staged = await stageCollabInboxUpload(upload, task, state.transfer, abort.signal);
          const admission = await state.service!.hold({
            requestId: upload.requestId,
            sessionId: upload.sessionId,
            task,
            guestId: upload.guestId,
            guest: upload.guest,
            text: upload.text,
            files: staged.files,
          });
          if (cancelled.current.has(`${upload.sessionId}\u0000${upload.requestId}`)) {
            await state.service!.cancel({ requestId: upload.requestId, sessionId: upload.sessionId, task });
            state.platform?.reportCollabInboxResult?.({
              requestId: upload.requestId,
              outcome: "failed",
              message: "The guest stopped uploading.",
            });
            return;
          }
          state.platform?.reportCollabInboxResult?.(resultFor(admission, upload.requestId));
        } catch {
          state.platform?.reportCollabInboxResult?.({
            requestId: upload.requestId,
            outcome: "failed",
            message: "The request could not be held.",
          });
        } finally {
          await staged?.cleanup().catch(() => undefined);
          pending.current.delete(key);
        }
      })();
      void run;
    };
    const handleCancel = (cancel: CollabInboxCancel) => {
      cancelled.current.add(`${cancel.sessionId}\u0000${cancel.requestId}`);
      const context = pending.current.get(`${cancel.sessionId}\u0000${cancel.requestId}`);
      context?.abort.abort();
      if (context) {
        void context.service.cancel({ requestId: cancel.requestId, sessionId: cancel.sessionId, task: context.task });
        return;
      }
      const state = current.current;
      if (state.service && state.scope && state.session?.sessionId === cancel.sessionId) {
        void state.service.cancel({ requestId: cancel.requestId, sessionId: cancel.sessionId, task: state.scope });
      }
    };
    const disposeUpload = api.onCollabInboxUpload((upload) => void handleUpload(upload));
    const disposeCancel = api.onCollabInboxCancel?.((cancel) => handleCancel(cancel));
    return () => {
      disposeUpload?.();
      disposeCancel?.();
    };
  }, []);

  // End the owner's held records exactly when this sharing window loses the session.
  useEffect(() => {
    const next =
      session?.ownedHere === true && scope && session.taskId === scope.taskId
        ? { sessionId: session.sessionId, scope, service }
        : null;
    const previous = active.current;
    if (next) {
      active.current = next;
      if (previous && previous.sessionId !== next.sessionId) void previous.service?.endShare({ sessionId: previous.sessionId });
      return;
    }
    if (previous) {
      active.current = null;
      void previous.service?.endShare({ sessionId: previous.sessionId });
    }
  }, [scope, service, session?.ownedHere, session?.sessionId, session?.taskId]);

  // The window itself goes away (app quit): drop what this window still held.
  useEffect(
    () => () => {
      const previous = active.current;
      active.current = null;
      if (previous) void previous.service?.endShare({ sessionId: previous.sessionId });
    },
    [],
  );

  // A removed guest's held requests and files are deleted like a co-editing guest's cursor state.
  const guestKey = session?.ownedHere ? session.guests.map((guest) => guest.id).join("\n") : null;
  useEffect(() => {
    if (!service || !session?.sessionId || guestKey === null) return;
    void service.retainGuests({
      sessionId: session.sessionId,
      guestIds: guestKey.length > 0 ? guestKey.split("\n") : [],
    });
  }, [guestKey, service, session?.sessionId]);

  return null;
}

/** Mounted once for the sharing window; resolves the service of the task's workspace. */
export function CollabInboxOwner() {
  const platform = useOptionalPlatform() as unknown as CollabInboxPlatform | null;
  const session = useCollabStore((store) => store.state?.session ?? null);
  const scope = useCollabStore((store) => store.scope);
  const fallback = useOptionalServices();
  const workspaceServices = useWorkspaceServices(scope?.workspacePath, scope?.remoteSessionId, scope?.workspaceIdentity);
  const service = resolveCollabInboxService(scope ? workspaceServices : fallback);
  return <CollabInboxBridge session={session} scope={scope} service={service} platform={platform} transfer={(scope ? workspaceServices : fallback)?.promptAttachmentTransferService} />;
}
