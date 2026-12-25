// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Feeds a subagent child's own session events into the runaway circuit breaker (specs/subagent-limits.md, row 3410).
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import {
  createSubagentCircuitBreaker,
  type SubagentCircuitDecision,
  type SubagentCircuitLimits,
} from "@orvlet/shared/subagent-circuit-breaker";

export const DEFAULT_SUBAGENT_CIRCUIT_LIMITS: SubagentCircuitLimits = {
  maxTurns: 200,
  maxTokens: 5_000_000,
  maxWallClockMs: 30 * 60_000,
  repeatedFailureLimit: 4,
  failureWindow: 8,
};

/** Environment overrides, like ORVLET_MAX_SUBAGENTS: whole positive numbers only, anything else is ignored. */
export function readSubagentCircuitEnv(env: NodeJS.ProcessEnv = process.env): Partial<SubagentCircuitLimits> {
  const whole = (name: string): number | undefined => {
    const raw = env[name]?.trim();
    if (!raw || !/^\d+$/u.test(raw)) return undefined;
    const value = Number(raw);
    return Number.isSafeInteger(value) && value > 0 ? value : undefined;
  };
  const wallSeconds = whole("ORVLET_SUBAGENT_MAX_WALL_CLOCK_SEC");
  return {
    ...(whole("ORVLET_SUBAGENT_MAX_TURNS") !== undefined ? { maxTurns: whole("ORVLET_SUBAGENT_MAX_TURNS")! } : {}),
    ...(whole("ORVLET_SUBAGENT_MAX_TOKENS") !== undefined ? { maxTokens: whole("ORVLET_SUBAGENT_MAX_TOKENS")! } : {}),
    ...(wallSeconds !== undefined ? { maxWallClockMs: wallSeconds * 1000 } : {}),
    ...(whole("ORVLET_SUBAGENT_REPEATED_FAILURE_LIMIT") !== undefined ? { repeatedFailureLimit: whole("ORVLET_SUBAGENT_REPEATED_FAILURE_LIMIT")! } : {}),
  };
}

/** Overrides apply field by field; anything that is not a positive whole number is ignored. */
export function resolveSubagentCircuitLimits(overrides?: Partial<SubagentCircuitLimits>): SubagentCircuitLimits {
  const next = { ...DEFAULT_SUBAGENT_CIRCUIT_LIMITS };
  for (const key of Object.keys(next) as Array<keyof SubagentCircuitLimits>) {
    const value = overrides?.[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) next[key] = value;
  }
  if (next.failureWindow > 1024) next.failureWindow = 1024;
  if (next.repeatedFailureLimit > next.failureWindow) next.repeatedFailureLimit = next.failureWindow;
  return next;
}

export interface SubagentCircuitTrip {
  readonly reason: string;
  readonly turns: number;
  readonly tokens: number;
  readonly elapsedMs: number;
  readonly lastFailingTool?: string;
  readonly message: string;
}

export interface SubagentCircuitGuard {
  observe(event: SessionEvent): void;
  observeCompactCompletion(usage?: { inputTokens?: unknown; outputTokens?: unknown }): void;
  /** Starts the wall-clock timer (a child stuck inside one command still trips on time). */
  start(): void;
  /** Stops the wall-clock timer; safe to call more than once. */
  dispose(): void;
  readonly tripped: SubagentCircuitTrip | undefined;
}

export function createSubagentCircuitGuard(options: {
  limits?: Partial<SubagentCircuitLimits>;
  now?: () => number;
  /** Called once, on the first trip: abort the child's turn here. */
  onTrip: (trip: SubagentCircuitTrip) => void;
  setInterval?: typeof setInterval;
  clearInterval?: typeof clearInterval;
}): SubagentCircuitGuard {
  const now = options.now ?? (() => Date.now());
  const limits = resolveSubagentCircuitLimits({ ...readSubagentCircuitEnv(), ...options.limits });
  const startMs = now();
  const breaker = createSubagentCircuitBreaker(limits, startMs);
  const calls = new Map<string, { tool: string; argumentsJson: string }>();
  let turns = 0;
  let tokens = 0;
  let lastFailingTool: string | undefined;
  let tripped: SubagentCircuitTrip | undefined;

  const handle = (decision: SubagentCircuitDecision): void => {
    if (decision.status !== "tripped" || tripped) return;
    const elapsedMs = Math.max(0, now() - startMs);
    const reason = decision.reason;
    const message =
      `Subagent paused by circuit breaker: ${reason} (turns ${turns}, tokens ${tokens}, running ${Math.round(elapsedMs / 1000)} s).` +
      (lastFailingTool ? ` Last failing tool: ${lastFailingTool}.` : "") +
      " Its running commands were stopped; decide whether to retry with a narrower task.";
    tripped = Object.freeze({ reason, turns, tokens, elapsedMs, ...(lastFailingTool ? { lastFailingTool } : {}), message });
    options.onTrip(tripped);
  };
  const feed = (event: Parameters<typeof breaker.observe>[0]): void => handle(breaker.observe(event));

  const charge = (usage: { inputTokens?: unknown; outputTokens?: unknown } = {}, nowMs = now()): void => {
    if (tripped) return;
    turns += 1;
    const input = typeof usage.inputTokens === "number" && usage.inputTokens > 0 ? Math.floor(usage.inputTokens) : 0;
    const output = typeof usage.outputTokens === "number" && usage.outputTokens > 0 ? Math.floor(usage.outputTokens) : 0;
    tokens += input + output;
    feed({ type: "turn", nowMs });
    feed({ type: "tokens", nowMs, input, output });
  };

  let interval: ReturnType<typeof setInterval> | undefined;

  return {
    get tripped() {
      return tripped;
    },
    start() {
      if (interval !== undefined) return;
      interval = (options.setInterval ?? setInterval)(() => feed({ type: "tick", nowMs: now() }), 1000);
      (interval as { unref?: () => void }).unref?.();
    },
    dispose() {
      if (interval !== undefined) (options.clearInterval ?? clearInterval)(interval);
      interval = undefined;
    },
    observeCompactCompletion: charge,
    observe(event) {
      if (tripped) return;
      const payload = (typeof event.payload === "object" && event.payload !== null ? event.payload : {}) as Record<string, unknown>;
      const nowMs = now();
      switch (event.type) {
        case SessionEventType.ModelRequest:
          // The final allowed answer can complete. Stop a continuation before it reaches the provider.
          if (turns >= limits.maxTurns || tokens >= limits.maxTokens) feed({ type: "turn", nowMs });
          return;
        case SessionEventType.ModelComplete:
          // Each summary response already charged the child, including sections before the boundary.
          if (payload.querySource !== "compact") charge((payload.usage ?? {}) as Record<string, unknown>, nowMs);
          return;
        case SessionEventType.ToolCallScheduled: {
          const id = typeof payload.toolCallId === "string" ? payload.toolCallId : undefined;
          if (!id) return;
          let argumentsJson = "null";
          try {
            argumentsJson = JSON.stringify(payload.input ?? null).slice(0, 70_000);
          } catch {
            argumentsJson = "null";
          }
          calls.set(id, { tool: typeof payload.toolName === "string" && payload.toolName ? payload.toolName : "unknown", argumentsJson });
          return;
        }
        case SessionEventType.ToolCallResult: {
          const id = typeof payload.toolCallId === "string" ? payload.toolCallId : "";
          calls.delete(id);
          feed({ type: "tool-succeeded", nowMs });
          return;
        }
        case SessionEventType.ToolCallError: {
          const id = typeof payload.toolCallId === "string" ? payload.toolCallId : "";
          const call = calls.get(id) ?? { tool: "unknown", argumentsJson: "null" };
          calls.delete(id);
          const error = (payload.error ?? {}) as { message?: unknown; type?: unknown };
          const message = typeof error.message === "string" && error.message.trim() ? error.message.slice(0, 2000) : String(error.type ?? "tool error");
          lastFailingTool = call.tool;
          feed({ type: "tool-failed", nowMs, tool: call.tool, argumentsJson: call.argumentsJson, errorSignature: message });
          return;
        }
        default:
          return;
      }
    },
  };
}
