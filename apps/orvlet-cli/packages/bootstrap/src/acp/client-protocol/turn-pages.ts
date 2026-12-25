// Page through a stored task's turns and items without loading the agent
// (specs/client-protocol-extensions.md, row 1847). A *turn* is a real, visible user message and the
// messages after it (the same turns `_orvlet/session/list_turns` returns); an *item* is one message.
// `unloaded` pages whole turns (ids and counts only); `summary` and `full` page items. A cursor is an
// anchor (`turn:<id>` or `item:<id>`) taken from an earlier page; paging continues after it going
// forward or before it going backward. An unknown anchor is refused, never guessed.
import { resolve } from "node:path";
import { z } from "zod";
import { forkSourceMessagesForSession, modelVisibleMessages, summarizeSessionTurns } from "@orvlet/core";
import type { MessageWithParts, SessionId, SessionStorePort } from "@orvlet/contracts";
import { AcpError, AcpErrorCode, parseParams } from "../protocol.js";
import { isLocalRootSessionOf } from "../session-snapshot.js";

export const TURN_PAGE_MAX_LIMIT = 100;
const FULL_TEXT_LIMIT = 50_000;
const FULL_TOOL_LIMIT = 20_000;

export const pageTurnsParamsSchema = z
  .object({
    cwd: z.string().min(1).max(4096).refine((value) => value.startsWith("/") || /^[A-Za-z]:[\\/]/u.test(value), { message: "must be an absolute path" }),
    sessionId: z.string().min(1).max(512),
    view: z.enum(["unloaded", "summary", "full"]).default("summary"),
    limit: z.number().int().min(1).max(TURN_PAGE_MAX_LIMIT).default(20),
    cursor: z.string().min(1).max(600).optional(),
    direction: z.enum(["forward", "backward"]).default("forward"),
  })
  .strict();

export type TurnPageStore = Pick<SessionStorePort, "getSession" | "messages">;

interface Item {
  itemId: string;
  turnId: string;
  turnIndex: number;
  message: MessageWithParts;
}

function clip(text: string, limit: number): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function stringify(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value) ?? "";
  } catch {
    return "";
  }
}

function previewOf(message: MessageWithParts): string {
  const text = message.parts
    .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join(" ")
    .replace(/\s+/gu, " ")
    .trim();
  return clip(text, 120);
}

function fullParts(message: MessageWithParts) {
  return message.parts.map((part) => {
    const record = part as unknown as Record<string, unknown>;
    if (part.type === "text" || part.type === "reasoning") return { type: part.type, text: clip(String(record.text ?? ""), FULL_TEXT_LIMIT) };
    if (part.type === "tool") {
      const state = (record.state ?? {}) as Record<string, unknown>;
      return {
        type: "tool",
        tool: String(record.tool ?? ""),
        status: String(state.status ?? ""),
        input: clip(stringify(state.input), FULL_TOOL_LIMIT),
        ...(state.output !== undefined ? { output: clip(stringify(state.output), FULL_TOOL_LIMIT) } : {}),
      };
    }
    return { type: part.type };
  });
}

function itemView(item: Item, view: "summary" | "full") {
  const info = item.message.info;
  const base = {
    itemId: item.itemId,
    turnId: item.turnId,
    role: info.role,
    createdAt: new Date(info.time.created).toISOString(),
    kinds: [...new Set(item.message.parts.map((part) => part.type))],
    preview: previewOf(item.message),
  };
  return view === "full" ? { ...base, parts: fullParts(item.message) } : base;
}

function unknownAnchor(cursor: string): AcpError {
  return new AcpError(AcpErrorCode.InvalidParams, "The cursor does not name a turn or item of this task.", {
    reason: "unknown_anchor",
    cursor,
  });
}

/** Pages already-loaded messages; exported for tests. */
export function pageTurnMessages(
  messages: readonly MessageWithParts[],
  request: { view: "unloaded" | "summary" | "full"; limit: number; cursor?: string; direction: "forward" | "backward" },
) {
  const turns = summarizeSessionTurns(messages);
  const byId = new Map(messages.map((message) => [String(message.info.id), message]));
  const items: Item[] = [];
  turns.forEach((turn, turnIndex) => {
    for (const id of turn.messageIds) {
      const message = byId.get(id);
      if (message) items.push({ itemId: id, turnId: turn.turnId, turnIndex, message });
    }
  });
  const turnTotals = { turns: turns.length, items: items.length };

  let anchorItem = -1; // index in `items`, the anchor itself
  let anchorTurn = -1;
  if (request.cursor !== undefined) {
    const separator = request.cursor.indexOf(":");
    const kind = separator > 0 ? request.cursor.slice(0, separator) : "";
    const id = separator > 0 ? request.cursor.slice(separator + 1) : "";
    if (kind === "item") {
      anchorItem = items.findIndex((item) => item.itemId === id);
      if (anchorItem < 0) throw unknownAnchor(request.cursor);
      anchorTurn = items[anchorItem]!.turnIndex;
    } else if (kind === "turn") {
      anchorTurn = turns.findIndex((turn) => turn.turnId === id);
      if (anchorTurn < 0) throw unknownAnchor(request.cursor);
    } else {
      throw unknownAnchor(request.cursor);
    }
  }

  if (request.view === "unloaded") {
    const indexes = turns.map((_, index) => index);
    const window =
      request.direction === "forward"
        ? indexes.filter((index) => anchorTurn < 0 || index > anchorTurn).slice(0, request.limit)
        : indexes.filter((index) => anchorTurn < 0 || index < anchorTurn).slice(-request.limit);
    const first = window[0];
    const last = window.at(-1);
    return {
      view: request.view,
      totals: turnTotals,
      turns: window.map((index) => ({
        turnId: turns[index]!.turnId,
        preview: turns[index]!.preview,
        itemCount: turns[index]!.messageIds.length,
      })),
      nextCursor: last !== undefined && last < turns.length - 1 ? `turn:${turns[last]!.turnId}` : null,
      previousCursor: first !== undefined && first > 0 ? `turn:${turns[first]!.turnId}` : null,
    };
  }

  // Item views. A turn anchor means "the whole turn is the anchor": forward continues after its
  // last item, backward before its first.
  const lastOfTurn = (turnIndex: number) => items.map((item) => item.turnIndex).lastIndexOf(turnIndex);
  const firstOfTurn = (turnIndex: number) => items.findIndex((item) => item.turnIndex === turnIndex);
  const fromIndex = (() => {
    if (request.cursor === undefined) return request.direction === "forward" ? 0 : items.length;
    if (anchorItem >= 0) return request.direction === "forward" ? anchorItem + 1 : anchorItem;
    return request.direction === "forward" ? lastOfTurn(anchorTurn) + 1 : firstOfTurn(anchorTurn);
  })();
  const window =
    request.direction === "forward"
      ? items.slice(fromIndex, fromIndex + request.limit)
      : items.slice(Math.max(0, fromIndex - request.limit), fromIndex);
  const startIndex = request.direction === "forward" ? fromIndex : Math.max(0, fromIndex - request.limit);
  const endIndex = startIndex + window.length; // exclusive
  const grouped: Array<{ turnId: string; preview: string; itemCount: number; items: ReturnType<typeof itemView>[] }> = [];
  for (const item of window) {
    let group = grouped.at(-1);
    if (!group || group.turnId !== item.turnId) {
      const turn = turns[item.turnIndex]!;
      group = { turnId: turn.turnId, preview: turn.preview, itemCount: turn.messageIds.length, items: [] };
      grouped.push(group);
    }
    group.items.push(itemView(item, request.view));
  }
  return {
    view: request.view,
    totals: turnTotals,
    turns: grouped,
    nextCursor: window.length > 0 && endIndex < items.length ? `item:${window.at(-1)!.itemId}` : null,
    previousCursor: window.length > 0 && startIndex > 0 ? `item:${window[0]!.itemId}` : null,
  };
}

export class TurnPager {
  constructor(private readonly store: TurnPageStore) {}

  async page(rawParams: unknown) {
    const params = parseParams(pageTurnsParamsSchema, rawParams);
    const folder = resolve(params.cwd);
    const info = await this.store.getSession(params.sessionId as SessionId);
    if (!info || !isLocalRootSessionOf(info, folder))
      throw new AcpError(AcpErrorCode.ResourceNotFound, `Session not found: ${params.sessionId}`);
    const stored = await this.store.messages({ sessionID: info.id });
    // Private composer rows (`!!command`) are the owner's alone and never reach a programmatic client.
    return pageTurnMessages(modelVisibleMessages(forkSourceMessagesForSession(stored, info)), {
      view: params.view,
      limit: params.limit,
      ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
      direction: params.direction,
    });
  }
}
