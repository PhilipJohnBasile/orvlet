// The stored-session requests of the ACP server that need no state of their own: listing a folder's
// sessions and the `_orvlet/session/*` append-context, list-turns and fork requests (specs/acp.md).
import { resolve } from "node:path";
import {
  appendContextParamsSchema,
  forkSessionParamsSchema,
  listSessionsParamsSchema,
  listTurnsParamsSchema,
  parseParams,
} from "./protocol.js";
import { isLocalRootSessionOf } from "./session-snapshot.js";
import type { AcpSession } from "./session.js";
import type { SessionInfo } from "@orvlet/contracts";

type FindSession = (sessionId: string) => AcpSession;

export async function listSessionsRequest(
  deps: { listStoredSessions: (directory: string) => Promise<SessionInfo[]> },
  params: unknown,
) {
  const request = parseParams(listSessionsParamsSchema, params);
  if (!request.cwd) return { sessions: [] };
  const cwd = resolve(request.cwd);
  const stored = await deps.listStoredSessions(cwd);
  return {
    sessions: stored
      .filter((info) => isLocalRootSessionOf(info, cwd))
      .map((info) => ({
        sessionId: String(info.id),
        cwd,
        title: info.title,
        updatedAt: new Date(info.time.updated).toISOString(),
      })),
  };
}

export async function appendContextRequest(find: FindSession, params: unknown) {
  const request = parseParams(appendContextParamsSchema, params);
  return find(request.sessionId).sdk.appendContext(request.items);
}

export async function listTurnsRequest(find: FindSession, params: unknown) {
  const request = parseParams(listTurnsParamsSchema, params);
  return { turns: await find(request.sessionId).sdk.listTurns() };
}

export async function forkSessionRequest(find: FindSession, params: unknown) {
  const request = parseParams(forkSessionParamsSchema, params);
  return find(request.sessionId).sdk.forkAtMessage({
    ...(request.atMessageId !== undefined ? { atMessageId: request.atMessageId } : {}),
    ...(request.throughTurn !== undefined ? { throughTurn: request.throughTurn } : {}),
    expectDrop: request.expectDrop,
  });
}
