import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { queueStateSchema, type CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import { CommandInbox } from "../../src/orvlet-protocol-v4/command-inbox.ts";
import { V4CommandExecutor } from "../../src/orvlet-protocol-v4/commands/executor.ts";
import { ProductProjection } from "../../src/orvlet-protocol-v4/product-projection.ts";
import { editPendingInputById } from "../../../core/src/runtime/methods/steering-input-editing.ts";
import {
  reservePendingInputById,
  releasePendingInputReservation,
} from "../../../core/src/runtime/methods/steering-input-reservations.ts";

export function queueFixture() {
  const sessionId = "session";
  const turnId = "turn";
  const traceContext = { traceId: "trace", spanId: "span" };
  const projection = new ProductProjection(sessionId, "epoch");
  let sequence = 0;
  let command = 0;
  let failRelease = false;
  const writes: unknown[] = [];
  const notifications: string[] = [];
  const snapshots: ReturnType<typeof read>[] = [];
  const read = () => queueStateSchema.parse(projection.getSnapshot().queue);
  function apply(event: SessionEvent) {
    projection.applyEvent({ ...event, sequenceNumber: ++sequence } as SessionEvent);
    snapshots.push(read());
  }
  const pendingInputs = ["q", "other", "compact"].map((id, index) => {
    const input = "Original " + id;
    const intent = {
      queueItemId: id,
      sourceCommandId: "source-" + id,
      clientId: "sender",
      kind: id === "compact" ? "compact" : "sendText",
      attachmentRefs: [{ ref: "attachment", fileName: "a.txt", mime: "text/plain", bytes: 5 }],
      requestedDelivery: "queue",
      admittedDelivery: "queue",
      queuePosition: index,
      admissionSeq: index + 1,
      admittedAt: 123,
      mode: "build",
      planEnabled: true,
      modelSelection: { providerId: "fixture", modelId: "model" },
    };
    apply({
      id: "event-" + id,
      type: SessionEventType.TurnSteerQueued,
      sessionId,
      payload: { input, pendingInputId: id, targetTurnId: turnId, intent, queueLength: index + 1 },
      turnId,
      timestamp: new Date(),
      traceId: "trace",
    } as unknown as SessionEvent);
    return { id, turnId, input, intent };
  });
  const runtime = {
    activeTurn: { pendingInputs, turnId, traceContext },
    sessionId,
    pendingInputReservations: new Map<string, string>(),
    sessionStore: {
      updateSessionInputs: async (value: unknown) => {
        writes.push(value);
      },
    },
    appendEvent: async (event: SessionEvent) => {
      if (
        failRelease &&
        event.type === SessionEventType.TurnSteerDispatchChanged &&
        (event.payload as { state: string }).state === "queued"
      ) {
        failRelease = false;
        throw new Error("Injected append failure");
      }
      apply(event);
    },
  };
  const record = {
    traceContext,
    app: {
      sessionId,
      reserveQueueItem: (pendingInputId: string, reservationId: string) =>
        reservePendingInputById.call(runtime as never, {
          pendingInputId,
          reservationId,
          traceContext: traceContext as never,
        }),
      releaseQueueItemReservation: (pendingInputId: string, reservationId: string) =>
        releasePendingInputReservation.call(runtime as never, {
          pendingInputId,
          reservationId,
          traceContext: traceContext as never,
        }),
      editQueueItem: (pendingInputId: string, newText: string) =>
        editPendingInputById.call(runtime as never, {
          pendingInputId,
          newText,
          traceContext: traceContext as never,
        }),
    },
  };
  const host = {
    getRecord: (sid: string) => (sid === sessionId ? record : undefined),
    getQueueItem: (_: string, id: string) => read().items.find((item) => item.queueItemId === id),
    afterLegacyStateMutation: async (_: unknown, reason: string) => {
      notifications.push(reason);
    },
  };
  const executor = new V4CommandExecutor(host as never);
  const inbox = new CommandInbox({ getRevision: () => sequence, getLogEpoch: () => "epoch" });
  async function send(
    clientId: string,
    type: CommandEnvelope["type"],
    payload: unknown,
    commandId = String(++command),
  ) {
    const admitted = await inbox.handle({
      commandId,
      type,
      payload,
      clientId,
      sessionId,
      issuedAt: Date.now(),
      baseRevision: sequence,
    });
    if (admitted.kind === "ack") return admitted.ack.status;
    try {
      await executor.execute(admitted.envelope);
      admitted.settle({ status: "accepted" });
      return "accepted";
    } catch (error) {
      admitted.settle({ status: "rejected" });
      if ((error as { reasonCode?: string }).reasonCode === "guard.queueItemEditLocked")
        return "locked";
      throw error;
    }
  }
  return {
    send,
    read,
    getRevision: () => sequence,
    writes,
    record,
    runtime,
    snapshots,
    notifications,
    failNextRelease: () => {
      failRelease = true;
    },
  };
}
