// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Subagent limits (specs/subagent-limits.md): a wrapper around the Agent tool's SubagentPort that
// refuses a launch when subagents are turned off for the project or the chat already runs its allowed
// number at once. The policy is read again when a new turn first launches a subagent, so a change made
// in Settings reaches a chat at its next idle point and never changes a turn already running.
import {
  AgentErrorCode,
  CoreErrorType,
  createCoreError,
  type SubagentPort,
} from "@orvlet/contracts";
import { combineSubagentCaps, type ResolvedSubagentPolicy } from "@orvlet/shared/subagent-limits";

export interface SubagentLimitsDeps {
  /** Reads the effective policy for this chat's project; a failure keeps the previous policy. */
  read: () => Promise<ResolvedSubagentPolicy>;
  /** The cap from the environment (ORVLET_MAX_SUBAGENTS); the smaller of it and the Settings cap applies. */
  envCap?: number;
  logger?: { warn: (message: string, context?: Record<string, unknown>) => void };
}

export function withSubagentLimits(port: SubagentPort, deps: SubagentLimitsDeps): SubagentPort {
  let policy: Pick<ResolvedSubagentPolicy, "allowed" | "maxConcurrent"> = { allowed: true };
  let policyTurnId: string | undefined;
  let policyRead = false;
  /** Launches that have not finished: a foreground one until it returns, a background one until it ends. */
  const active = new Set<symbol>();

  const refresh = async (turnId: string | undefined) => {
    if (policyRead && policyTurnId === turnId) return;
    try {
      const next = await deps.read();
      policy = { allowed: next.allowed, ...(next.maxConcurrent !== undefined ? { maxConcurrent: next.maxConcurrent } : {}) };
    } catch (error) {
      deps.logger?.warn("Subagent limits could not be read; the previous limits stay", {
        event: "subagent_limits.read_failed",
        errorName: error instanceof Error ? error.name : typeof error,
      });
    }
    policyRead = true;
    policyTurnId = turnId;
  };

  /** Launches waiting for a slot, in arrival order; a slot is handed over (token added) before the wake. */
  const waiting: Array<{ token: symbol; wake: () => void }> = [];
  let currentMax: number | undefined;
  const grant = () => {
    while (waiting.length > 0 && (currentMax === undefined || active.size < currentMax)) {
      const next = waiting.shift()!;
      active.add(next.token);
      next.wake();
    }
  };

  return {
    ...port,
    async launch(request, options) {
      await refresh(request.turnId);
      if (!policy.allowed) {
        throw createCoreError(CoreErrorType.ConfigurationError, "Subagents are turned off for this project in Settings. Do the work in this chat instead.", {
          context: { code: AgentErrorCode.SUBAGENT_UNAVAILABLE, reason: "disabled", toolName: "Agent" },
          recoverable: true,
        });
      }
      currentMax = combineSubagentCaps(policy.maxConcurrent, deps.envCap);
      const token = Symbol("subagent-launch");
      if (currentMax !== undefined && (active.size >= currentMax || waiting.length > 0)) {
        // Over the cap: the launch waits its turn (and says so) instead of failing.
        let wake!: () => void;
        const turn = new Promise<void>((resolve) => {
          wake = resolve;
        });
        const entry = { token, wake };
        waiting.push(entry);
        options?.onQueued?.({ running: active.size, max: currentMax, position: waiting.length });
        const onAbort = () => {
          const index = waiting.indexOf(entry);
          if (index >= 0) waiting.splice(index, 1);
          wake();
        };
        options?.signal?.addEventListener("abort", onAbort, { once: true });
        if (options?.signal?.aborted) onAbort();
        await turn;
        options?.signal?.removeEventListener("abort", onAbort);
        if (options?.signal?.aborted && !active.has(token)) {
          throw options.signal.reason ?? new Error("The subagent launch was cancelled while waiting for a free slot.");
        }
      } else {
        active.add(token);
      }
      const release = () => {
        active.delete(token);
        grant();
      };
      try {
        const output = await port.launch(request, options);
        if (output.status === "async_launched" && port.waitForTask) {
          void port.waitForTask(output.agentId).then(release, release);
        } else {
          release();
        }
        return output;
      } catch (error) {
        release();
        throw error;
      }
    },
  };
}
