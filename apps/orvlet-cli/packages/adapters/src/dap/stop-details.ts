// What a result shows after a stop: top frames and the first inexpensive scope's variables.

import type { DebugStopDetails } from "@orvlet/contracts";
import { toFrames, toScopes, toThreads, toVariables } from "./convert.js";
import type { DapSession } from "./session.js";

export const STOP_FRAMES = 5;
export const STOP_VARIABLES = 25;
export const STOP_VALUE_CHARS = 200;

export async function firstThreadId(session: DapSession, deadline: number, signal?: AbortSignal): Promise<number> {
  const threads = toThreads(await session.request("threads", undefined, deadline, signal));
  const first = threads[0];
  if (!first) throw new Error("The debugger reported no threads");
  return first.id;
}

/** Reads the stop's frames and locals and records the top frame on the session's stop. */
export async function readStopDetails(
  session: DapSession,
  deadline: number,
  signal?: AbortSignal,
): Promise<DebugStopDetails> {
  const stop = session.stop;
  if (!stop) return { frames: [], variables: [] };
  const threadId = stop.threadId ?? (await firstThreadId(session, deadline, signal));
  stop.threadId = threadId;
  const frames = toFrames(
    await session.request("stackTrace", { threadId, startFrame: 0, levels: STOP_FRAMES }, deadline, signal),
  ).slice(0, STOP_FRAMES);
  const top = frames[0];
  if (!top) return { frames, variables: [] };
  stop.frameId = top.id;
  stop.frameName = top.name;
  stop.line = top.line;
  stop.column = top.column;
  if (top.path) stop.path = top.path;
  const scopes = toScopes(await session.request("scopes", { frameId: top.id }, deadline, signal));
  const scope = scopes.find((candidate) => !candidate.expensive && candidate.variablesReference > 0);
  if (!scope) return { frames, variables: [] };
  const variables = toVariables(
    await session.request("variables", { variablesReference: scope.variablesReference }, deadline, signal),
    STOP_VARIABLES,
    STOP_VALUE_CHARS,
  );
  return { frames, scopeName: scope.name, variables };
}
