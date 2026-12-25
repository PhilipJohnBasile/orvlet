// The `session/compact` request of the ACP client side (specs/external-agents.md, "Context
// compaction"). It is an Orvlet extension, so method-not-found is an answer, not a failure.
import { asRecord } from "./acp-wire.js";
import { JsonRpcResponseError, type JsonRpcPeer } from "./json-rpc-peer.js";

export interface AcpCompactOutcome {
  supported: boolean;
  methodUsed?: "session/compact" | "_kiro/session/compact";
  summary?: string;
}

export async function requestSessionCompact(input: {
  peer: JsonRpcPeer;
  method?: "session/compact" | "_kiro/session/compact";
  sessionId: string;
  timeoutMs: number;
  translateError(error: unknown): Promise<Error>;
}): Promise<AcpCompactOutcome> {
  const method = input.method ?? "session/compact";
  try {
    const result = await input.peer.request(
      method,
      { sessionId: input.sessionId },
      { timeoutMs: input.timeoutMs },
    );
    const summary = asRecord(result).summary;
    return {
      supported: true,
      methodUsed: method,
      ...(typeof summary === "string" && summary.trim() ? { summary: summary.trim() } : {}),
    };
  } catch (error) {
    if (error instanceof JsonRpcResponseError && error.code === -32601) return { supported: false };
    throw await input.translateError(error);
  }
}

/**
 * Multi-backend standalone ACP compaction (`specs/qwen-execution-hardening.md` §16): tries each
 * configured method in order and gracefully returns `{ supported: false }` only when every
 * method answers JSON-RPC -32601 (method not found).
 */
export async function requestSessionCompactWithFallback(input: {
  peer: JsonRpcPeer;
  methods?: readonly ("session/compact" | "_kiro/session/compact")[];
  sessionId: string;
  timeoutMs: number;
  translateError(error: unknown): Promise<Error>;
}): Promise<AcpCompactOutcome> {
  const methods = input.methods && input.methods.length > 0
    ? input.methods
    : (["session/compact", "_kiro/session/compact"] as const);
  for (const method of methods) {
    const outcome = await requestSessionCompact({
      peer: input.peer,
      method,
      sessionId: input.sessionId,
      timeoutMs: input.timeoutMs,
      translateError: input.translateError,
    });
    if (outcome.supported) return outcome;
  }
  return { supported: false };
}

export interface AcpSteeringNote {
  readonly id: string;
  readonly text: string;
  readonly createdAtMs: number;
  readonly requiresPermissionCheck: boolean;
}

/**
 * Single-owner mid-turn steering queue for multi-backend ACP runs: collects user steering notes
 * while a backend turn is executing and drains them atomically after tool-call completion.
 */
export function createAcpSteeringQueue(options: { readonly maxPending?: number; readonly now?: () => number } = {}) {
  const maxPending = Math.max(1, options.maxPending ?? 16);
  const now = options.now ?? Date.now;
  let seq = 0;
  const pending: AcpSteeringNote[] = [];

  return {
    enqueue(text: string, opts: { readonly requiresPermissionCheck?: boolean } = {}): AcpSteeringNote | null {
      const trimmed = text.trim();
      if (!trimmed) return null;
      seq += 1;
      const note: AcpSteeringNote = {
        id: `steer-${seq}`,
        text: trimmed,
        createdAtMs: now(),
        requiresPermissionCheck: opts.requiresPermissionCheck === true,
      };
      if (pending.length >= maxPending) pending.shift();
      pending.push(note);
      return note;
    },
    peekCount(): number {
      return pending.length;
    },
    drainAfterToolCall(): AcpSteeringNote[] {
      if (pending.length === 0) return [];
      return pending.splice(0, pending.length);
    },
  };
}
