// Reply previews for cold-start session summaries (specs/dots.md, Activity). Stored summaries come
// from the session store and carry no conversation snapshot, so Dot Activity rows lost their last
// reply after a relaunch. Only sessions with a profile identity are read, and only a bounded number.

/** Same bound as a live sessions-index preview. */
export const STORED_PREVIEW_MAX_CHARS = 120;
/** Most recent profiled sessions whose messages are read at cold start. */
export const STORED_PREVIEW_MAX_SESSIONS = 20;

interface StoredMessage {
  info: { role?: string };
  parts: ReadonlyArray<{ type?: string; text?: unknown; synthetic?: unknown }>;
}

function lastAssistantText(messages: readonly StoredMessage[]): string | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]!;
    if (message.info.role !== "assistant") continue;
    const text = message.parts
      .filter((part) => part.type === "text" && typeof part.text === "string" && !part.synthetic)
      .map((part) => part.text as string)
      .join("")
      .trim();
    if (text) return text.slice(0, STORED_PREVIEW_MAX_CHARS);
  }
  return undefined;
}

export async function withStoredReplyPreviews<
  T extends {
    sessionId: string;
    lastActivityAt: number;
    agentProfile?: unknown;
    lastAssistantPreview?: string;
  },
>(summaries: readonly T[], loadMessages: (sessionId: string) => Promise<readonly StoredMessage[]>) {
  const chosen = new Set(
    summaries
      .filter((summary) => summary.agentProfile !== undefined && !summary.lastAssistantPreview)
      .sort((left, right) => right.lastActivityAt - left.lastActivityAt)
      .slice(0, STORED_PREVIEW_MAX_SESSIONS)
      .map((summary) => summary.sessionId),
  );
  return Promise.all(
    summaries.map(async (summary): Promise<T> => {
      if (!chosen.has(summary.sessionId)) return summary;
      const messages = await loadMessages(summary.sessionId).catch(() => null);
      const preview = messages ? lastAssistantText(messages) : undefined;
      return preview ? { ...summary, lastAssistantPreview: preview } : summary;
    }),
  );
}
