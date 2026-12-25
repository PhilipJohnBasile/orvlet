import { hashClaimCapsuleReceiptData } from "./claim-capsule.js";

export interface SubagentCircuitLimits {
  maxTurns: number;
  maxTokens: number;
  maxWallClockMs: number;
  repeatedFailureLimit: number;
  failureWindow: number;
}

export type SubagentCircuitEvent =
  | { type: "tick"; nowMs: number }
  | { type: "turn"; nowMs: number }
  | { type: "tokens"; nowMs: number; input: number; output: number }
  | { type: "tool-succeeded"; nowMs: number }
  | { type: "tool-failed"; nowMs: number; tool: string; argumentsJson: string; errorSignature: string };

type TripReason = "turn-limit" | "token-limit" | "wall-clock-limit" | "repeated-tool-failure" | "invalid-event";

export type SubagentCircuitDecision =
  | { status: "ok"; turnsLeft: number; tokensLeft: number; wallClockMsLeft: number }
  | Readonly<{
      status: "tripped";
      reason: TripReason;
      pauseSubagent: true;
      abortTurn: true;
      terminateOwnedChildCommands: true;
    }>;

function validCounter(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** A one-run breaker. A reset is a new instance, with the old instance staying terminal. */
export function createSubagentCircuitBreaker(config: SubagentCircuitLimits, startMs: number) {
  const { maxTurns, maxTokens, maxWallClockMs, repeatedFailureLimit, failureWindow } = config;
  if (![maxTurns, maxTokens, maxWallClockMs, repeatedFailureLimit, failureWindow].every(
    (value) => validCounter(value) && value > 0,
  ) || repeatedFailureLimit > failureWindow || failureWindow > 1024 ||
    !Number.isFinite(startMs) || !Number.isFinite(startMs + maxWallClockMs)) {
    throw new RangeError("Invalid subagent circuit breaker limits or clock.");
  }
  let turns = 0;
  let tokens = 0;
  let lastMs = startMs;
  const recent: { args: string; error: string }[] = [];
  let terminal: Extract<SubagentCircuitDecision, { status: "tripped" }> | undefined;

  function trip(reason: TripReason) {
    terminal = Object.freeze({
      status: "tripped", reason, pauseSubagent: true, abortTurn: true, terminateOwnedChildCommands: true,
    });
    recent.length = 0;
    return terminal;
  }

  return {
    observe(event: SubagentCircuitEvent): SubagentCircuitDecision {
      if (terminal) return terminal;
      if (!Number.isFinite(event.nowMs) || event.nowMs < lastMs) return trip("invalid-event");
      lastMs = event.nowMs;
      const elapsed = lastMs - startMs;
      if (elapsed >= maxWallClockMs) return trip("wall-clock-limit");

      switch (event.type) {
        case "turn":
          if (tokens >= maxTokens) return trip("token-limit");
          if (turns >= maxTurns) return trip("turn-limit");
          turns++;
          break;
        case "tokens": {
          const { input, output } = event;
          if (!validCounter(input) || !validCounter(output)) return trip("invalid-event");
          if (input > maxTokens - tokens || output > maxTokens - tokens - input) return trip("token-limit");
          tokens += input + output;
          break;
        }
        case "tool-succeeded":
          recent.length = 0;
          break;
        case "tool-failed": {
          const { tool, argumentsJson, errorSignature } = event;
          if (typeof tool !== "string" || !tool.trim() || tool.length > 1024 ||
              typeof argumentsJson !== "string" || argumentsJson.length > 72_000 ||
              typeof errorSignature !== "string" || !errorSignature.trim() || errorSignature.length > 4096) {
            return trip("invalid-event");
          }
          let args: string;
          try {
            args = hashClaimCapsuleReceiptData([tool, JSON.parse(argumentsJson)]);
          } catch {
            return trip("invalid-event");
          }
          const error = hashClaimCapsuleReceiptData([tool, errorSignature.trim().replace(/\s+/g, " ")]);
          recent.push({ args, error });
          if (recent.length > failureWindow) recent.shift();
          if (recent.filter((entry) => entry.args === args).length >= repeatedFailureLimit ||
              recent.filter((entry) => entry.error === error).length >= repeatedFailureLimit) {
            return trip("repeated-tool-failure");
          }
          break;
        }
        case "tick":
          break;
        default:
          return trip("invalid-event");
      }
      return { status: "ok", turnsLeft: maxTurns - turns, tokensLeft: maxTokens - tokens, wallClockMsLeft: maxWallClockMs - elapsed };
    },
  };
}
