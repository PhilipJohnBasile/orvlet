// The desired breakpoint set of one manager, kept across launches and sent to every live session
// (specs/debugging.md "Tool": set_breakpoint / remove_breakpoint).

import type { DebugBreakpointItem, DebugBreakpointRequest } from "@orvlet/contracts";
import { toBreakpointReplies } from "./convert.js";
import type { DapSession } from "./session.js";

const MAX_BREAKPOINTS = 200;

export class BreakpointUnsupportedError extends Error {
  override name = "BreakpointUnsupportedError";
}

export class BreakpointSet {
  private readonly source = new Map<string, DebugBreakpointItem[]>();
  private functions: DebugBreakpointItem[] = [];

  list(): DebugBreakpointItem[] {
    return [...[...this.source.values()].flat(), ...this.functions].map((item) => ({ ...item }));
  }

  get size(): number {
    return [...this.source.values()].reduce((count, items) => count + items.length, 0) + this.functions.length;
  }

  /** Adds or replaces one breakpoint; returns false when the limit is reached. */
  add(request: DebugBreakpointRequest): boolean {
    const item: DebugBreakpointItem = {
      kind: request.functionName ? "function" : "source",
      ...(request.path ? { path: request.path } : {}),
      ...(request.line ? { line: request.line } : {}),
      ...(request.functionName ? { functionName: request.functionName } : {}),
      ...(request.condition ? { condition: request.condition } : {}),
      ...(request.hitCondition ? { hitCondition: request.hitCondition } : {}),
      verified: false,
      message: "pending until a debug session starts",
    };
    const existed = this.remove(request);
    if (!existed && this.size >= MAX_BREAKPOINTS) return false;
    if (item.kind === "function") this.functions.push(item);
    else this.source.set(item.path!, [...(this.source.get(item.path!) ?? []), item]);
    return true;
  }

  /** Removes one breakpoint; returns whether it existed. */
  remove(request: DebugBreakpointRequest): boolean {
    if (request.functionName) {
      const before = this.functions.length;
      this.functions = this.functions.filter((item) => item.functionName !== request.functionName);
      return this.functions.length !== before;
    }
    const items = this.source.get(request.path!) ?? [];
    const kept = items.filter((item) => item.line !== request.line);
    if (kept.length === 0) this.source.delete(request.path!);
    else this.source.set(request.path!, kept);
    return kept.length !== items.length;
  }

  /** Sends every stored breakpoint to a session that is starting (before configurationDone). */
  async sendAll(session: DapSession, deadline: number, signal?: AbortSignal): Promise<void> {
    for (const path of this.source.keys()) await this.sendFile(session, path, deadline, signal);
    if (this.functions.length === 0) return;
    if (session.capabilities.supportsFunctionBreakpoints === true) {
      await this.sendFunctions(session, deadline, signal);
      return;
    }
    for (const item of this.functions) {
      item.verified = false;
      item.message = `${session.adapter.name} does not support function breakpoints`;
    }
  }

  /** Checks the adapter can express the request before it is stored. */
  assertSupported(session: DapSession, request: DebugBreakpointRequest): void {
    const capabilities = session.capabilities;
    if (request.functionName && capabilities.supportsFunctionBreakpoints !== true) {
      throw new BreakpointUnsupportedError(`${session.adapter.name} does not support function breakpoints`);
    }
    if (request.condition && capabilities.supportsConditionalBreakpoints !== true) {
      throw new BreakpointUnsupportedError(`${session.adapter.name} does not support breakpoint conditions`);
    }
    if (request.hitCondition && capabilities.supportsHitConditionalBreakpoints !== true) {
      throw new BreakpointUnsupportedError(`${session.adapter.name} does not support hit count conditions`);
    }
  }

  /** Sends the breakpoints affected by `request` (its file, or all function breakpoints). */
  async sendAffected(session: DapSession, request: DebugBreakpointRequest, deadline: number, signal?: AbortSignal): Promise<void> {
    if (request.functionName) await this.sendFunctions(session, deadline, signal);
    else await this.sendFile(session, request.path!, deadline, signal);
  }

  private async sendFile(session: DapSession, path: string, deadline: number, signal?: AbortSignal): Promise<void> {
    const items = this.source.get(path) ?? [];
    const body = await session.request(
      "setBreakpoints",
      {
        source: { path },
        breakpoints: items.map((item) => ({
          line: item.line,
          ...(item.condition ? { condition: item.condition } : {}),
          ...(item.hitCondition ? { hitCondition: item.hitCondition } : {}),
        })),
        lines: items.map((item) => item.line),
      },
      deadline,
      signal,
    );
    applyReplies(items, toBreakpointReplies(body));
  }

  private async sendFunctions(session: DapSession, deadline: number, signal?: AbortSignal): Promise<void> {
    const body = await session.request(
      "setFunctionBreakpoints",
      {
        breakpoints: this.functions.map((item) => ({
          name: item.functionName,
          ...(item.condition ? { condition: item.condition } : {}),
          ...(item.hitCondition ? { hitCondition: item.hitCondition } : {}),
        })),
      },
      deadline,
      signal,
    );
    applyReplies(this.functions, toBreakpointReplies(body));
  }
}

function applyReplies(items: DebugBreakpointItem[], replies: ReturnType<typeof toBreakpointReplies>): void {
  items.forEach((item, index) => {
    const reply = replies[index];
    if (!reply) return;
    item.verified = reply.verified;
    if (reply.line !== undefined && reply.line !== item.line) item.boundLine = reply.line;
    else delete item.boundLine;
    if (reply.message) item.message = reply.message;
    else delete item.message;
  });
}
