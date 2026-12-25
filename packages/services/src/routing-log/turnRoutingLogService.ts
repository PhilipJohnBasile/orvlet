// Per-turn routing log of the Local Host (specs/specialist-workbench.md, row 2741): one line per finished turn of a local
// project naming the path that answered it, in the rotating local file the Specialists tab reads. Never breaks a turn.
import type { Event } from "@orvlet/rpc";
import { isRemoteWorkspaceIdentity } from "@orvlet/shared";
import { createRoutingLog, type RoutingPath } from "@orvlet/shared/node/routing-log";
import type { OrvletTaskIndexTerminalEvent } from "../orvlet-agent/orvletTaskIndexSyncer.js";
import type { HistoryAgent } from "../memory/projectHistoryHost.js";

interface MessageLike {
  info: { role: string; time?: { created?: number } };
  parts: ReadonlyArray<{ type: string; text?: unknown }>;
}

/** Which path answered the turn that ended with `kind`/`phase`, from what the turn did. */
export function routingPathOf(input: { kind: OrvletTaskIndexTerminalEvent["kind"]; phase?: string; replyParts: ReadonlyArray<{ type: string }> }): RoutingPath {
  if (input.kind === "turn.failed" || input.phase === "error") return "error";
  const usedTools = input.replyParts.some((part) => part.type === "tool");
  const answered = input.replyParts.some((part) => part.type === "text");
  if (usedTools) return "tool-agent-loop";
  return answered ? "model" : "deterministic";
}

export function createTurnRoutingLog(options: {
  file: string;
  terminalEvents: Event<OrvletTaskIndexTerminalEvent>;
  agent: HistoryAgent;
  now?: () => number;
  logger?: { warn(message: string, details?: Record<string, unknown>): void };
}): { whenIdle(): Promise<void>; dispose(): void } {
  const now = options.now ?? Date.now;
  const log = createRoutingLog({ file: options.file, now });
  const pending = new Set<Promise<unknown>>();

  async function record(event: OrvletTaskIndexTerminalEvent): Promise<void> {
    const target = event.target;
    const identity = target.workspaceIdentity?.trim();
    if (target.remoteSessionId || (identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)))) return;
    const snapshot = await options.agent.readSession({ ...target, runtimePolicy: "existing-only" });
    const messages = snapshot.messages as unknown as MessageLike[];
    let last = -1;
    messages.forEach((message, index) => {
      if (message.info.role === "user") last = index;
    });
    if (last < 0) return;
    const user = messages[last]!;
    const query = user.parts.map((part) => (part.type === "text" && typeof part.text === "string" ? part.text : "")).join(" ").trim();
    const replyParts = messages.slice(last + 1).flatMap((message) => message.parts);
    const started = user.info.time?.created;
    const latencyMs = typeof started === "number" ? Math.max(0, now() - started) : 0;
    const path = routingPathOf({ kind: event.kind, ...(event.phase ? { phase: event.phase } : {}), replyParts });
    await log.logTurn(path, latencyMs, query, { sessionId: target.sessionId, phase: event.phase ?? event.kind });
  }

  const subscription = options.terminalEvents((event) => {
    const run = record(event).catch((error: unknown) =>
      options.logger?.warn("Routing log could not record a turn", { error: error instanceof Error ? error.message : String(error) }),
    );
    pending.add(run);
    void run.finally(() => pending.delete(run));
  });

  return {
    async whenIdle() {
      while (pending.size > 0) await Promise.allSettled([...pending]);
    },
    dispose() {
      subscription.dispose();
    },
  };
}
