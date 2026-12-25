// Running and inspecting a session: resume/steps/pause and the read actions
// (specs/debugging.md "Tool").

import type {
  DebugFailureCode,
  DebugFrame,
  DebugResumeKind,
  DebugResumeOutcome,
  DebugScope,
  DebugSessionSelector,
  DebugThread,
  DebugVariable,
} from "@orvlet/contracts";
import { DapRequestError, DapTimeoutError } from "./connection.js";
import { clip, toFrames, toScopes, toThreads, toVariables } from "./convert.js";
import type { DapSession } from "./session.js";
import { firstThreadId } from "./stop-details.js";
import type { SessionTree, TreeOutcome } from "./tree.js";

export const EVALUATE_MAX_CHARS = 8 * 1024;

const RESUME_COMMANDS: Record<DebugResumeKind, string> = {
  continue: "continue",
  next: "next",
  stepIn: "stepIn",
  stepOut: "stepOut",
};

type ErrorFactory = (code: DebugFailureCode, message: string) => Error;
type Snapshot = (outcome: TreeOutcome, session: DapSession, mark: number) => Promise<DebugResumeOutcome>;

export class DebugInspector {
  constructor(
    private readonly tree: SessionTree,
    private readonly error: ErrorFactory,
  ) {}

  async resume(
    request: DebugSessionSelector & { kind: DebugResumeKind; threadId?: number },
    deadline: number,
    signal: AbortSignal | undefined,
    snapshot: Snapshot,
  ): Promise<DebugResumeOutcome> {
    const session = this.live(request.sessionId);
    if (session.state !== "stopped") {
      throw this.error(
        "invalid_request",
        `The program is not stopped (session ${session.id} is ${session.state}). Use pause to stop it, or output to see what it printed.`,
      );
    }
    const threadId = request.threadId ?? session.stop?.threadId ?? (await firstThreadId(session, deadline, signal));
    const since = this.tree.seq;
    const mark = session.outputMark;
    const stoppedAt = session.stop;
    session.state = "running";
    session.stop = undefined;
    try {
      await session.request(RESUME_COMMANDS[request.kind], { threadId }, deadline, signal);
    } catch (error) {
      // The adapter refused the request (for example an unknown thread), so the program did not
      // move: it is still stopped where it was, unless an event has already changed the state.
      if (error instanceof DapRequestError && session.state === "running" && session.stop === undefined) {
        session.state = "stopped";
        session.stop = stoppedAt;
      }
      // A resume the adapter did not acknowledge in time is still a running program.
      if (!(error instanceof DapTimeoutError)) throw error;
      return snapshot("running", session, mark);
    }
    return snapshot(await this.tree.waitForOutcome(since, deadline, signal), session, mark);
  }

  async pause(
    request: DebugSessionSelector & { threadId?: number },
    deadline: number,
    signal: AbortSignal | undefined,
    snapshot: Snapshot,
  ): Promise<DebugResumeOutcome> {
    const session = this.live(request.sessionId);
    const mark = session.outputMark;
    if (session.state === "stopped") return snapshot("stopped", session, mark);
    const since = this.tree.seq;
    const threadId = request.threadId ?? (await firstThreadId(session, deadline, signal));
    await session.request("pause", { threadId }, deadline, signal);
    return snapshot(await this.tree.waitForOutcome(since, deadline, signal), session, mark);
  }

  async threads(request: DebugSessionSelector, deadline: number, signal?: AbortSignal): Promise<DebugThread[]> {
    const session = this.live(request.sessionId);
    return toThreads(await session.request("threads", undefined, deadline, signal));
  }

  async stackTrace(
    request: DebugSessionSelector & { threadId?: number; levels: number },
    deadline: number,
    signal?: AbortSignal,
  ): Promise<{ threadId: number; frames: DebugFrame[]; totalFrames?: number }> {
    const session = this.live(request.sessionId);
    const threadId = request.threadId ?? session.stop?.threadId ?? (await firstThreadId(session, deadline, signal));
    const body = await session.request("stackTrace", { threadId, startFrame: 0, levels: request.levels }, deadline, signal);
    const frames = toFrames(body).slice(0, request.levels);
    return { threadId, frames, ...(typeof body.totalFrames === "number" ? { totalFrames: body.totalFrames } : {}) };
  }

  async scopes(
    request: DebugSessionSelector & { frameId?: number },
    deadline: number,
    signal?: AbortSignal,
  ): Promise<{ frameId: number; scopes: DebugScope[] }> {
    const session = this.live(request.sessionId);
    const frameId = request.frameId ?? this.currentFrame(session);
    return { frameId, scopes: toScopes(await session.request("scopes", { frameId }, deadline, signal)) };
  }

  async variables(
    request: DebugSessionSelector & { variablesReference: number },
    deadline: number,
    signal?: AbortSignal,
  ): Promise<DebugVariable[]> {
    const session = this.live(request.sessionId);
    return toVariables(
      await session.request("variables", { variablesReference: request.variablesReference }, deadline, signal),
    );
  }

  async evaluate(
    request: DebugSessionSelector & { expression: string; frameId?: number },
    deadline: number,
    signal?: AbortSignal,
  ): Promise<{ result: string; type?: string; variablesReference: number }> {
    const session = this.live(request.sessionId);
    const frameId = request.frameId ?? session.stop?.frameId;
    const body = await session.request(
      "evaluate",
      { expression: request.expression, context: "repl", ...(frameId === undefined ? {} : { frameId }) },
      deadline,
      signal,
    );
    return {
      result: clip(typeof body.result === "string" ? body.result : String(body.result ?? ""), EVALUATE_MAX_CHARS),
      ...(typeof body.type === "string" && body.type.length > 0 ? { type: body.type } : {}),
      variablesReference: typeof body.variablesReference === "number" ? body.variablesReference : 0,
    };
  }

  private live(sessionId: string | undefined): DapSession {
    const session = this.tree.select(sessionId);
    if (!session) {
      throw this.error(
        "no_session",
        sessionId === undefined
          ? "No debug session. Start one with action launch or attach."
          : `No debug session ${sessionId}. Use action sessions to list them.`,
      );
    }
    if (!session.live) {
      const exit = session.exitCode === undefined ? "" : ` with exit code ${session.exitCode}`;
      const reason = session.endMessage ? ` ${session.endMessage}` : "";
      throw this.error("no_session", `Debug session ${session.id} has ended${exit}.${reason} Use output to read what it printed.`);
    }
    return session;
  }

  private currentFrame(session: DapSession): number {
    const frameId = session.stop?.frameId;
    if (frameId === undefined) {
      throw this.error("invalid_request", "No current frame: the program is not stopped. Pass frame_id from stack_trace.");
    }
    return frameId;
  }
}
