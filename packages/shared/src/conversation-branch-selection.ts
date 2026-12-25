export interface ConversationBranchSelection {
  branchCutAfterMessageId?: string;
  rewindCreatedMessageId?: string;
  rewindKeptMessageIds?: readonly string[];
  rewindTargetMessageId?: string;
}

/** Project active ancestry identically for runtime resume, fork and Host history. */
export function selectConversationBranch<T extends { info: { id: string } }>(
  messages: readonly T[],
  options: ConversationBranchSelection = {},
): T[] {
  if (!options.rewindTargetMessageId) return [...messages];
  const messagesById = new Map(messages.map((message) => [message.info.id, message]));
  const targetIndex = messages.findIndex(
    (message) => message.info.id === options.rewindTargetMessageId,
  );
  const kept = options.rewindKeptMessageIds
    ? options.rewindKeptMessageIds
        .map((messageId) => messagesById.get(messageId))
        .filter((message): message is T => message !== undefined)
    : targetIndex >= 0
      ? messages.slice(0, targetIndex)
      : [...messages];

  if (options.branchCutAfterMessageId) {
    const cutIndex = messages.findIndex(
      (message) => message.info.id === options.branchCutAfterMessageId,
    );
    // The append-only store retains the discarded branch. Only later inserts follow the cut.
    return cutIndex >= 0 ? [...kept, ...messages.slice(cutIndex + 1)] : kept;
  }

  if (options.rewindKeptMessageIds) {
    if (!options.rewindCreatedMessageId) return kept;
    const createdIndex = messages.findIndex(
      (message) => message.info.id === options.rewindCreatedMessageId,
    );
    return createdIndex >= 0 ? [...kept, ...messages.slice(createdIndex)] : kept;
  }
  if (targetIndex < 0) return [...messages];
  if (!options.rewindCreatedMessageId) return kept;
  const createdIndex = messages.findIndex(
    (message) => message.info.id === options.rewindCreatedMessageId,
  );
  return createdIndex >= 0 ? [...kept, ...messages.slice(createdIndex)] : kept;
}
