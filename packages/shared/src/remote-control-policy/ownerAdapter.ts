// A phone command is admitted by the existing runtime. This adapter owns only its temporary lease.
import type { RemoteControlAction, RemoteControlActionResult } from "../remoteControl.js";
import type { CommandAck, CommandEnvelope, ConversationSnapshot } from "../orvlet-protocol-v4/index.js";
import { decideRemoteAction } from "./remoteControlProjection.js";

export interface RemoteConversationLease {
  store: {
    getState(): { snapshot: ConversationSnapshot | null };
    subscribe(listener: () => void): () => void;
  };
  release(): void;
}
export interface RemoteActionOwnerPort {
  acquire(taskId: string): RemoteConversationLease;
  createCommand(input: Pick<CommandEnvelope, "type" | "sessionId" | "payload">): CommandEnvelope;
  sendCommand(command: CommandEnvelope): Promise<CommandAck>;
}
export type RemoteActionOutcome = Omit<RemoteControlActionResult, "actionId">;

/** No accepted queue, retries, approval broker or session state lives in this adapter. */
export function dispatchRemoteAction(
  owner: RemoteActionOwnerPort,
  action: RemoteControlAction,
  onDone: (result: RemoteActionOutcome) => void,
  timeoutMs = 15_000,
): () => void {
  const lease = owner.acquire(action.taskId);
  let disposed = false;
  let submitted = false;
  let unsubscribe: (() => void) | undefined;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    clearTimeout(timer);
    unsubscribe?.();
    lease.release();
  };
  const finish = (result: RemoteActionOutcome) => {
    if (disposed) return;
    dispose();
    onDone(result);
  };
  const timer = setTimeout(() => finish({ outcome: "failed", message: "The task could not be read on your host." }), timeoutMs);
  const handle = () => {
    const snapshot = lease.store.getState().snapshot;
    if (disposed || submitted || !snapshot || snapshot.sessionId !== action.taskId) return;
    submitted = true;
    const decision = decideRemoteAction(action.request, snapshot, { includePrivateShell: true });
    if (decision.kind === "refused" || decision.kind === "stale") {
      finish({ outcome: decision.kind, message: decision.message });
      return;
    }
    const attachments = (action.files ?? []).map((file) => ({ ref: file.path, fileName: file.fileName, mime: file.mime, bytes: file.bytes }));
    const resolvedAnswer = decision.kind === "resolveInteraction"
      ? (attachments.length > 0 && !("optionId" in decision.answer)
          ? ("content" in decision.answer
              ? { ...decision.answer, content: { ...decision.answer.content, attachments } }
              : { ...decision.answer, content: { attachments } })
          : decision.answer)
      : undefined;
    try {
      const command = owner.createCommand({
        sessionId: action.taskId,
        type: decision.kind,
        payload: decision.kind === "sendText"
          ? { text: decision.text, turnOrigin: "remote-bridge" as const, ...(attachments.length ? { attachments } : {}) }
          : decision.kind === "stop"
            ? (decision.expectedForegroundExecutionId ? { expectedForegroundExecutionId: decision.expectedForegroundExecutionId } : {})
            : { interactionId: decision.interactionId, answer: resolvedAnswer! },
      });
      void owner.sendCommand(command).then((ack) => {
        const accepted = ack.status === "accepted" || ack.status === "duplicate" || ack.status === "noop";
        finish(accepted
          ? { outcome: "done", ...(command.type === "sendText" ? { commandId: command.commandId } : {}) }
          : { outcome: "failed", message: "Your host could not do that now." });
      }, () => finish({ outcome: "failed", message: "Your host could not do that now." }));
    } catch {
      finish({ outcome: "failed", message: "Your host could not do that now." });
    }
  };
  unsubscribe = lease.store.subscribe(handle);
  if (disposed) unsubscribe();
  else handle();
  return dispose;
}
