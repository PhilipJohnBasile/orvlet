import { createHash } from "node:crypto";
import {
  selectActiveConversationBranch,
  type MessageWithParts,
  type SessionInfo,
  type ReadSessionContextInput,
  type ReadSessionContextOutput,
} from "@orvlet/contracts";
import { isPrivateComposerMessage } from "./private-messages.js";

interface Cursor {
  version: 1;
  anchor: string;
  digest: string;
  partId: string;
  offset: number;
}
interface TextEntry {
  messageId: string;
  partId: string;
  role: "user" | "assistant";
  text: string;
  beforeCompaction: boolean;
}
const MAX_MESSAGES = 100_000;
const MAX_TEXT_CHARS = 16_777_216;

/** Pure projection over the owning store's decrypted messages; never changes conversation state. */
export function buildRawHistoryExcerpts(input: {
  session: SessionInfo;
  messages: MessageWithParts[];
  parsed: ReadSessionContextInput;
  signal: AbortSignal;
}): ReadSessionContextOutput {
  const { session, parsed, signal } = input;
  signal.throwIfAborted();
  if (parsed.sessionId !== session.id) throw new Error("Historical session identity differs.");
  if (input.messages.length > MAX_MESSAGES)
    throw new Error("Historical transcript exceeds the scan limit.");
  const cursor = parsed.cursor ? decodeCursor(parsed.cursor) : undefined;
  const end = cursor
    ? input.messages.findIndex((m) => m.info.id === cursor.anchor)
    : input.messages.length - 1;
  if (cursor && end < 0) throw new Error("Historical cursor snapshot is no longer available.");
  const snapshot = input.messages.slice(0, end + 1);
  const revert = session.revert;
  const ids = new Set(snapshot.map((m) => m.info.id));
  if (ids.size !== snapshot.length) throw new Error("Historical message IDs are not unique.");
  if (
    revert?.kind === "conversation_rewind" ||
    revert?.createdMessageID ||
    revert?.targetMessageID ||
    revert?.branchCutAfterMessageID ||
    revert?.keptMessageIDs
  ) {
    const required = [
      revert.targetMessageID,
      revert.branchCutAfterMessageID,
      revert.createdMessageID,
      ...(revert.keptMessageIDs ?? []),
    ].filter((id): id is NonNullable<typeof id> => !!id);
    if (!revert.targetMessageID || required.some((id) => !ids.has(id))) {
      throw new Error("Historical rewind ancestry is unavailable.");
    }
  }
  const active = selectActiveConversationBranch(snapshot, {
    rewindTargetMessageId: revert?.targetMessageID,
    rewindCreatedMessageId: revert?.createdMessageID,
    rewindKeptMessageIds: revert?.keptMessageIDs,
    branchCutAfterMessageId: revert?.branchCutAfterMessageID,
  });
  const compactIndex = active.findLastIndex((m) => m.parts.some((p) => p.type === "compaction"));
  const entries: TextEntry[] = [];
  const partIds = new Set<string>();
  let scannedChars = 0;
  for (const [index, message] of active.entries()) {
    signal.throwIfAborted();
    if (message.info.sessionID !== session.id)
      throw new Error("Historical message session identity differs.");
    if (
      isPrivateComposerMessage(message.info) ||
      message.info.semantics?.providerVisibility === "hidden" ||
      message.info.semantics?.transcriptVisibility === "hidden" ||
      message.info.semantics?.kind === "system_reminder" ||
      message.info.semantics?.kind === "todo_reminder" ||
      (message.info.role === "user" &&
        (message.info.synthetic || message.info.visibility === "model-only"))
    )
      continue;
    for (const part of message.parts) {
      signal.throwIfAborted();
      if (
        part.type !== "text" ||
        part.ignored ||
        part.synthetic ||
        /<\/?system-reminder\b/i.test(part.text)
      )
        continue;
      if (part.sessionID !== session.id || part.messageID !== message.info.id)
        throw new Error("Historical text identity differs.");
      if (partIds.has(part.id)) throw new Error("Historical text part IDs are not unique.");
      partIds.add(part.id);
      scannedChars += part.text.length;
      if (scannedChars > MAX_TEXT_CHARS) throw new Error("Historical text exceeds the scan limit.");
      entries.push({
        messageId: message.info.id,
        partId: part.id,
        role: message.info.role,
        text: part.text,
        beforeCompaction: compactIndex >= 0 && index < compactIndex,
      });
    }
  }
  const digest = createHash("sha256")
    .update(
      JSON.stringify({
        sessionId: session.id,
        workspaceIdentity: session.workspaceID?.trim() || session.directory,
        query: parsed.query,
        revert,
        entries,
      }),
    )
    .digest("hex");
  if (cursor && cursor.digest !== digest)
    throw new Error("Historical cursor is stale or belongs to another query.");
  const words = parsed.query.toLocaleLowerCase("en").split(/\s+/u).filter(Boolean);
  const matches = entries.filter((e) =>
    words.every((word) => e.text.toLocaleLowerCase("en").includes(word)),
  );
  const start = cursor ? matches.findIndex((e) => e.partId === cursor.partId) : 0;
  signal.throwIfAborted();
  if (cursor && (start < 0 || cursor.offset > matches[start]!.text.length))
    throw new Error("Historical cursor position is unavailable.");
  if (
    cursor &&
    cursor.offset > 0 &&
    /[\uD800-\uDBFF]/u.test(matches[start]!.text.charAt(cursor.offset - 1)) &&
    /[\uDC00-\uDFFF]/u.test(matches[start]!.text.charAt(cursor.offset))
  )
    throw new Error("Historical cursor splits a text character.");
  const excerpts: NonNullable<ReadSessionContextOutput["excerpts"]> = [];
  let remaining = Math.min(6000, (parsed.maxTokens ?? 6000) * 4);
  let next: Cursor | undefined;
  for (let i = start; i < matches.length; i++) {
    signal.throwIfAborted();
    const entry = matches[i]!;
    const from = cursor && i === start ? cursor.offset : 0;
    if (remaining === 0 || excerpts.length === 20) {
      next = {
        version: 1,
        anchor: snapshot.at(-1)!.info.id,
        digest,
        partId: entry.partId,
        offset: from,
      };
      break;
    }
    let to = Math.min(entry.text.length, from + remaining);
    // Do not split an astral character across pages.
    if (to < entry.text.length && /[\uD800-\uDBFF]/u.test(entry.text.charAt(to - 1))) to--;
    if (to === from && entry.text.length > from) {
      next = {
        version: 1,
        anchor: snapshot.at(-1)!.info.id,
        digest,
        partId: entry.partId,
        offset: from,
      };
      break;
    }
    excerpts.push({
      messageId: entry.messageId,
      partId: entry.partId,
      role: entry.role,
      text: entry.text.slice(from, to),
      startChar: from,
      endChar: to,
      beforeLatestCompaction: entry.beforeCompaction,
    });
    remaining -= to - from;
    if (to < entry.text.length) {
      next = {
        version: 1,
        anchor: snapshot.at(-1)!.info.id,
        digest,
        partId: entry.partId,
        offset: to,
      };
      break;
    }
  }
  const nextCursor = next ? Buffer.from(JSON.stringify(next)).toString("base64url") : undefined;
  if (nextCursor && nextCursor.length > 2048)
    throw new Error("Historical cursor exceeds its limit.");
  return {
    status: "success",
    sessionId: session.id,
    title: session.title,
    strategy: parsed.strategy,
    query: parsed.query,
    source: "local",
    mode: "raw-history",
    messageCount: active.length,
    selectedMessageCount: new Set(excerpts.map((e) => e.messageId)).size,
    truncated: !!next,
    content: excerpts.length
      ? excerpts
          .map(
            (e) =>
              `[${e.messageId}/${e.partId} ${e.role} chars ${e.startChar}-${e.endChar}]\n${e.text}`,
          )
          .join("\n\n")
      : "No matching historical text excerpts.",
    excerpts,
    references: excerpts.map((e) => ({ messageId: e.messageId, partId: e.partId, role: e.role })),
    ...(nextCursor ? { nextCursor } : {}),
  };
}

function decodeCursor(value: string): Cursor {
  if (value.length > 2048 || !/^[A-Za-z0-9_-]+$/u.test(value))
    throw new Error("Invalid historical cursor.");
  const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as Partial<Cursor>;
  if (
    parsed.version !== 1 ||
    typeof parsed.anchor !== "string" ||
    typeof parsed.partId !== "string" ||
    typeof parsed.digest !== "string" ||
    !/^[a-f0-9]{64}$/u.test(parsed.digest) ||
    !Number.isSafeInteger(parsed.offset) ||
    parsed.offset! < 0 ||
    Object.keys(parsed).some(
      (k) => !["version", "anchor", "digest", "partId", "offset"].includes(k),
    )
  ) {
    throw new Error("Invalid historical cursor.");
  }
  return parsed as Cursor;
}
