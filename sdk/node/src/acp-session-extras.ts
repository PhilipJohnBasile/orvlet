// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
// Session requests beyond prompting (specs/acp.md): append context without a turn (row 1856) and
// fork at an earlier message with a drop guard (row 1880).

type Request = (method: string, params: unknown) => Promise<unknown>;

/** An item added to a session without starting a turn (`appendContext`). */
export type AppendContextItem =
  | { kind: "message"; text: string }
  | { kind: "raw"; role: "user" | "assistant"; text: string };

export interface SessionTurn {
  /** The id of the turn's user message. */
  turnId: string;
  preview: string;
  messageIds: string[];
}

export type ForkSessionInput = (
  | { atMessageId: string; throughTurn?: never }
  | { throughTurn: string; atMessageId?: never }
) & { expectDrop: { turnIds: readonly string[] } };

export interface ForkSessionResult {
  sessionId: string;
  copiedMessageCount: number;
  droppedMessageIds: string[];
  droppedTurnIds: string[];
}

export async function appendContextRequest(request: Request, sessionId: string, items: readonly AppendContextItem[]) {
  return (await request("_orvlet/session/append_context", { sessionId, doNotRun: true, items })) as { messageIds: string[] };
}

export async function listTurnsRequest(request: Request, sessionId: string): Promise<SessionTurn[]> {
  return ((await request("_orvlet/session/list_turns", { sessionId })) as { turns: SessionTurn[] }).turns;
}

export async function forkSessionRequest(request: Request, sessionId: string, input: ForkSessionInput): Promise<ForkSessionResult> {
  return (await request("_orvlet/session/fork", { sessionId, ...input })) as ForkSessionResult;
}
