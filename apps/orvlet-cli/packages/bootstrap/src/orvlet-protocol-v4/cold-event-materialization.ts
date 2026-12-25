import { recoverExternalAgentElicitations } from "./acp-elicitation-recovery.js";
import { SessionEventType, SESSION_ENTRY_CONTEXT_CAPACITY_NOTICE, readUnattendedFullAccessNoticeEntry, selectActiveConversationBranch, type MessageWithParts, type SessionEvent } from "@orvlet/contracts";
import { goalVerificationEntriesFromSessionEntries } from "./transcript-hydration.js";
import type {
  ConversationMaterializationSource,
  PersistedConversationMaterializationStore,
} from "./cold-event-merge-types.js";


/**
 * Sole entrypoint for cold materialization of permanent facts.
 *
 * The previous bridge read the full message/part read-only, but did not read session.revert to cut off
 * the branch it returned to, nor session_target; as a result, runtime resume / stable fork used the
 * active branch, and upgrade projections restored the old branch and set goal back to null.
 */
export async function loadPersistedConversationMaterialization(input: {
  memoryEvents: readonly SessionEvent[];
  persistedMessages?: MessageWithParts[];
  sessionId: string;
  store?: PersistedConversationMaterializationStore;
}): Promise<ConversationMaterializationSource> {
  if (!input.store) {
    // With no sessionStore old-time bridge, artificially filling in target:null is wrong, not "no read"
    // Assuming "the permanent layer is clearly empty", so only the in-memory TargetChanged is pushed and synthesis is forced.
    return {
      goalVerificationEntries: [],
      memoryEvents: [...input.memoryEvents],
      messages: [],
    };
  }
  const sessionID = input.sessionId as import("@orvlet/contracts").SessionId;
  const [session, allMessages, target, entries] = await Promise.all([
    input.store.getSession(sessionID),
    input.persistedMessages ?? input.store.messages({ sessionID }),
    input.store.readTarget({ sessionID }),
    input.store.sessionEntries ? input.store.sessionEntries({ sessionID }) : Promise.resolve([]),
  ]);
  const messages = selectActiveConversationBranch(allMessages, {
    branchCutAfterMessageId: session?.revert?.branchCutAfterMessageID,
    rewindCreatedMessageId: session?.revert?.createdMessageID,
    rewindKeptMessageIds: session?.revert?.keptMessageIDs,
    rewindTargetMessageId: session?.revert?.targetMessageID,
  });
  const sharedContextMessage = messages.find(
    (message) =>
      message.info.role === "user" &&
      message.info.source === "shared_context" &&
      message.info.semantics?.origin === "import" &&
      message.info.semantics?.kind === "shared_context",
  );
  const sharedContextEntry = entries.find((entry) => entry.type === "v4/shared_context_import");
  const sharedContextData =
    sharedContextEntry?.data && typeof sharedContextEntry.data === "object"
      ? (sharedContextEntry.data as Record<string, unknown>)
      : undefined;
  const contextId =
    typeof sharedContextData?.contextId === "string" ? sharedContextData.contextId : undefined;
  const shareUrl =
    typeof sharedContextData?.shareUrl === "string" ? sharedContextData.shareUrl : undefined;
  const status = sharedContextData?.status;
  const sharedContextImport =
    sharedContextMessage && session?.title?.trim()
      ? contextId &&
        shareUrl &&
        ["pending", "reserved", "attached", "discarded"].includes(String(status))
        ? {
            contextId,
            title: session.title.trim(),
            shareUrl,
            status: status as "pending" | "reserved" | "attached" | "discarded",
          }
        : { title: session.title.trim() }
      : undefined;
  const activeMessageIds = new Set(messages.map((message) => String(message.info.id)));
  const activeTurnIds = new Set(
    messages.flatMap((message) =>
      message.info.anchor?.turnId ? [String(message.info.anchor.turnId)] : [],
    ),
  );
  const inactiveTurnIds = [
    ...new Set(
      allMessages.flatMap((message) => {
        const turnId = message.info.anchor?.turnId ? String(message.info.anchor.turnId) : null;
        return turnId && !activeMessageIds.has(String(message.info.id)) && !activeTurnIds.has(turnId)
          ? [turnId]
          : [];
      }),
    ),
  ];
  // Stored unattended Full access notices (row #3453) join the memory events unless the live copy is still there.
  const liveEventIds = new Set(input.memoryEvents.map((event) => String(event.id)));
  const storedNotices = entries.flatMap((entry) => {
    const event = readUnattendedFullAccessNoticeEntry(entry, input.sessionId);
    return event && !liveEventIds.has(String(event.id)) ? [event] : [];
  });
  return {
    contextCapacityNoticeEntries: entries.filter((entry) => entry.type === SESSION_ENTRY_CONTEXT_CAPACITY_NOTICE),
    turnBriefEntries: entries.filter((entry) => entry.type === "runtime/turn_brief"),
    goalVerificationEntries: goalVerificationEntriesFromSessionEntries(entries),
    memoryEvents: [...recoverExternalAgentElicitations({ sessionId: input.sessionId, entries, messages, memoryEvents: input.memoryEvents }), ...input.memoryEvents, ...storedNotices].filter((event) => {
      if (event.type !== SessionEventType.TurnBriefChanged) return true;
      const brief = (event.payload as { brief?: { startMessageId: string; endMessageId: string } }).brief;
      return !brief || (activeMessageIds.has(brief.startMessageId) && activeMessageIds.has(brief.endMessageId));
    }),
    messages,
    ...(inactiveTurnIds.length > 0 ? { inactiveTurnIds } : {}),
    ...(sharedContextImport ? { sharedContextImport } : {}),
    target,
  };
}
