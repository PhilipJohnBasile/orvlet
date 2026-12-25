import type {
  MessageWithParts,
  SessionId,
  SessionInputRecord,
  SessionStorePort,
} from "@orvlet/contracts";
import {
  compactExecutionEvidenceBySourceCommandId,
  restorableQueuedInput,
  unstartedRunRetryCandidate,
} from "@orvlet/core";
import type { CommandAck } from "@orvlet/shared/orvlet-protocol-v4";
import type { PersistentCommandFactSource } from "./persistent-command-index.js";

const V4_COMMAND_FACT_SESSION_ENTRY = "v4/command_fact";

function commandAck(value: unknown): CommandAck | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const ack = value as Partial<CommandAck>;
  if (typeof ack.commandId !== "string" || ack.commandId.length === 0) return null;
  if (ack.status !== "accepted" && ack.status !== "rejected" && ack.status !== "failed") {
    return null;
  }
  if (typeof ack.revisionAtDecision !== "number") return null;
  return ack as CommandAck;
}

function discardedSourceCommandId(record: SessionInputRecord): string | undefined {
  for (const candidate of [record.payload.conversationInputIntent, record.payload.intent]) {
    if (!candidate || typeof candidate !== "object" || Array.isArray(candidate)) continue;
    const sourceCommandId = (candidate as Record<string, unknown>).sourceCommandId;
    if (typeof sourceCommandId === "string" && sourceCommandId.length > 0) {
      return sourceCommandId;
    }
  }
  return undefined;
}

export async function loadPersistentCommandFacts(
  store: SessionStorePort,
  sessionId: SessionId,
  options: { discardAdmittedOnLoad?: boolean } = {},
): Promise<Partial<Record<PersistentCommandFactSource, CommandAck[]>>> {
  const [messages, entries, discardedInputs] = await Promise.all([
    store.messages({ sessionID: sessionId }),
    store.sessionEntries?.({ sessionID: sessionId, type: V4_COMMAND_FACT_SESSION_ENTRY }) ?? [],
    options.discardAdmittedOnLoad
      ? (store.listSessionInputs?.({ sessionID: sessionId }) ?? [])
      : Promise.all([
          store.listSessionInputs?.({ sessionID: sessionId, status: "discarded" }) ?? [],
          // cancelled is also a durable terminal input fact: if it is only discarded on read here, the user initially removed it.
          // The queue item returns unknown after 512-entry LRU eviction, and may execute again with commandId.
          store.listSessionInputs?.({ sessionID: sessionId, status: "cancelled" }) ?? [],
        ]).then(([discarded, cancelled]) => [...discarded, ...cancelled]),
  ]);
  const facts: Record<PersistentCommandFactSource, Map<string, CommandAck>> = {
    transcript: new Map(),
    timeline: new Map(),
    child: new Map(),
    discarded: new Map(),
  };
  const compactExecution = compactExecutionEvidenceBySourceCommandId(
    messages as MessageWithParts[],
  );
  for (const message of messages as MessageWithParts[]) {
    for (const part of message.parts) {
      if (part.type !== "timeline" || !part.sourceCommandId) continue;
      facts.timeline.set(part.sourceCommandId, {
        commandId: part.sourceCommandId,
        status: "accepted",
        revisionAtDecision: 0,
      });
    }
    const sourceCommandId = message.info.anchor?.sourceCommandId;
    if (!sourceCommandId || facts.transcript.has(sourceCommandId)) continue;
    facts.transcript.set(sourceCommandId, {
      commandId: sourceCommandId,
      status: "accepted",
      revisionAtDecision: 0,
    });
  }

  for (const entry of entries) {
    const data =
      entry.data && typeof entry.data === "object" && !Array.isArray(entry.data)
        ? (entry.data as Record<string, unknown>)
        : null;
    const source = data?.source;
    const ack = commandAck(data?.ack);
    if ((source === "timeline" || source === "child") && ack) {
      facts[source].set(ack.commandId, ack);
    }
  }

  for (const record of discardedInputs) {
    let terminalStatus = record.status;
    let terminalReason = record.statusReason;
    if (record.status === "admitted" && options.discardAdmittedOnLoad) {
      // A never-promoted queue prompt is restored by the resumed runtime, not discarded
      // (specs/session-auto-reconnect.md, row 2555) — unless its turn already reached the
      // transcript, in which case restoring it would send it twice.
      const restorable = restorableQueuedInput(record);
      const restorableSourceId = restorable?.intent.sourceCommandId;
      const recordedSourceCommandId = discardedSourceCommandId(record);
      const compactEvidence =
        record.kind === "compact" && recordedSourceCommandId
          ? compactExecution.get(recordedSourceCommandId)
          : undefined;
      if (compactEvidence) {
        // The compact left the queue and its exact command ID is in the context_compaction
        // timeline. Promote the durable input against that timeline message: it must not be
        // restored, and a completed compact must not surface as a discarded/cancelled failure.
        await store.markSessionInputPromoted?.({
          id: record.id,
          sessionID: sessionId,
          promotedMessageID: compactEvidence.messageID,
        });
        continue;
      }
      if (restorable && !(restorableSourceId && facts.transcript.has(restorableSourceId))) {
        continue;
      }
      // An accepted start-now message whose turn never started waits for its one retry
      // (specs/interrupted-turns.md, "Accepted runs that never started", row 3177). It stays
      // admitted, and a query answers accepted, not unknown, so no client offers a second send.
      // The session owner retries or discards it when the task is loaded.
      const unstarted = unstartedRunRetryCandidate(record);
      if (unstarted && !facts.transcript.has(unstarted.commandId)) {
        facts.discarded.set(unstarted.commandId, {
          commandId: unstarted.commandId,
          status: "accepted",
          revisionAtDecision: 0,
          result: { type: "inputAccepted", delivery: "startNow", inputId: unstarted.commandId },
        });
        continue;
      }
      await store.settleSessionInput?.({
        id: record.id,
        sessionID: sessionId,
        status: "discarded",
        reason: "session_resumed",
      });
      terminalStatus = "discarded";
      terminalReason = "session_resumed";
    }
    if (terminalStatus !== "discarded" && terminalStatus !== "cancelled") {
      continue;
    }
    const sourceCommandId = discardedSourceCommandId(record);
    if (!sourceCommandId) continue;
    const discardedOnRestart =
      terminalStatus === "discarded" && terminalReason === "session_resumed";
    const cancelledReasonCode =
      terminalReason?.startsWith("fault.") ||
      terminalReason?.startsWith("proto.") ||
      terminalReason?.startsWith("guard.")
        ? terminalReason
        : "fault.command.inputCancelled";
    facts.discarded.set(sourceCommandId, {
      commandId: sourceCommandId,
      status: "failed",
      reasonCode: discardedOnRestart
        ? "fault.command.inputDiscardedOnRestart"
        : cancelledReasonCode,
      message: discardedOnRestart
        ? "Input was discarded when the CLI restarted; confirm before resending."
        : "Input was cancelled before it entered the transcript.",
      revisionAtDecision: 0,
      ...(discardedOnRestart
        ? {
            // The previous query lost session_input.delivery, so the renderer only puts all of it.
            // It is discarded on restart when the loss can be recovered; queue/guide is only old runtime.
            result: { type: "inputDisposition" as const, delivery: record.delivery },
          }
        : {}),
    });
  }

  return Object.fromEntries(
    Object.entries(facts).map(([source, values]) => [source, [...values.values()]]),
  ) as Partial<Record<PersistentCommandFactSource, CommandAck[]>>;
}

export async function savePersistentCommandFact(
  store: SessionStorePort,
  sessionId: SessionId,
  source: Extract<PersistentCommandFactSource, "timeline" | "child">,
  ack: CommandAck,
  metadata?: Record<string, unknown>,
): Promise<void> {
  if (!store.saveSessionEntry) throw new Error("fault.command.persistentFactStoreUnavailable");
  const now = Date.now();
  await store.saveSessionEntry({
    id: `v4_command_fact:${source}:${ack.commandId}`,
    sessionID: sessionId,
    type: V4_COMMAND_FACT_SESSION_ENTRY,
    time: { created: now, updated: now },
    data: { source, ack, ...(metadata ? { metadata } : {}) },
  });
}
