// SPDX-License-Identifier: Apache-2.0
// YOLO latch (specs/dec-2026-audit-council-upgrades.md, ledger row #3453): while an unattended turn
// (routine-cron, remote-bridge, subagent) runs, nothing raises the task to Full access.
import {
  evaluateUnattendedModeRaise,
  resolveUnattendedPermissionMode,
  type TurnOrigin,
  type TurnOriginStamp,
} from "@orvlet/shared/dec2026-audit-hardening";
import { CoreErrorType, createCoreError } from "./deps.js";
import type { AgentRuntimeInternal } from "./internal.js";

/** The unattended origin of the runtime's active turn, once that turn applied its own submission. */
export function activeUnattendedTurnOrigin(runtime: Pick<AgentRuntimeInternal, "activeTurn">): TurnOrigin | undefined {
  const origin = runtime.activeTurn?.unattendedOrigin;
  return origin && origin !== "human-interactive" ? origin : undefined;
}

/**
 * No Full access in an unattended turn: the mode the active unattended turn is evaluated in
 * (`build` instead of `yolo`/`turbo`); the stored mode is untouched.
 */
export function unattendedEffectiveMode<M extends string>(runtime: Pick<AgentRuntimeInternal, "activeTurn" | "config">, mode: M): M | "build" {
  return resolveUnattendedPermissionMode(fullAccessAttenuationOrigin(runtime, activeUnattendedTurnOrigin(runtime)), mode).mode;
}

/** Inputs the runtime starts on its own; without an origin stamp they fail closed (row #3453). */
const RUNTIME_STARTED_INPUT_SOURCES: ReadonlySet<string> = new Set(["background_task", "subagent_message", "goal-continuation"]);
const ACTOR_TASK_TYPES: ReadonlySet<string> = new Set(["workflow_child", "nested_workflow_child"]);
/** Recent turns' origin stamps by turn ID, per runtime; enough for any task still running. */
const MAX_RECORDED_STAMPS = 256;
const turnOriginStamps = new WeakMap<object, Map<string, TurnOriginStamp>>();

/** Records the origin stamp of a turn that has just applied its submission. */
export function recordTurnOriginStamp(runtime: object, turnId: string | undefined, stamp: TurnOriginStamp): void {
  if (!turnId) return;
  let stamps = turnOriginStamps.get(runtime);
  if (!stamps) {
    stamps = new Map();
    turnOriginStamps.set(runtime, stamps);
  }
  stamps.delete(turnId);
  stamps.set(turnId, stamp);
  if (stamps.size > MAX_RECORDED_STAMPS) stamps.delete(stamps.keys().next().value as string);
}

/** The origin stamp of a turn of this runtime, when it is still recorded. */
export function turnOriginStampFor(runtime: object, turnId: string | undefined): TurnOriginStamp | undefined {
  return turnId ? turnOriginStamps.get(runtime)?.get(turnId) : undefined;
}

/** The stamp of the runtime's most recently started turn (the turn a goal continuation follows). */
export function lastTurnOriginStamp(runtime: object): TurnOriginStamp | undefined {
  const stamps = turnOriginStamps.get(runtime);
  if (!stamps || stamps.size === 0) return undefined;
  return [...stamps.values()].at(-1);
}

/** The active turn's stamp: its unattended origin and automation, for turns started from it. */
export function activeTurnOriginStamp(runtime: Pick<AgentRuntimeInternal, "activeTurn">): TurnOriginStamp | undefined {
  const turn = runtime.activeTurn;
  if (!turn?.unattendedOrigin) return undefined;
  return { origin: turn.unattendedOrigin, ...(turn.unattendedAutomationId ? { automationId: turn.unattendedAutomationId } : {}) };
}

/**
 * The origin a child runtime (subagent, workflow actor) is started under: the root origin of the
 * active turn. A subagent's own `subagent` origin passes on the origin of the turn that started it.
 */
export function childRuntimeParentOrigin(runtime: Pick<AgentRuntimeInternal, "activeTurn" | "config">): TurnOrigin {
  const origin = runtime.activeTurn?.unattendedOrigin;
  if (!origin) return "automatic";
  if (origin === "subagent") return runtime.config.parentTurnOrigin ?? "automatic";
  return origin;
}

/**
 * The origin whose Full access is kept out: none for a subagent of a person's attended interactive
 * turn, which keeps that turn's mode (it still has the push/merge/tag lock as a subagent).
 */
export function fullAccessAttenuationOrigin(
  runtime: { readonly config: Pick<AgentRuntimeInternal["config"], "parentTurnOrigin" | "taskType"> },
  origin: TurnOrigin | undefined,
): TurnOrigin | undefined {
  if (origin === "subagent" && runtime.config.taskType === "subagent_child" && runtime.config.parentTurnOrigin === "human-interactive") {
    return undefined;
  }
  return origin;
}

/** Turn options that carry a stamp into a runtime-started turn; none for a missing stamp. */
export function turnOptionsForStamp(stamp: TurnOriginStamp | undefined): { turnOrigin?: TurnOrigin; automationId?: string } {
  if (!stamp) return {};
  return { turnOrigin: stamp.origin, ...(stamp.automationId ? { automationId: stamp.automationId } : {}) };
}

/** The turn's unattended origin from its start options, its submission and the runtime's own scope. */
export function resolveRegularTurnUnattendedOrigin(
  runtime: Pick<AgentRuntimeInternal, "config">,
  options: {
    readonly turnOrigin?: TurnOrigin;
    readonly automationId?: string;
    readonly queryId?: string;
    /** A queued remote message keeps its origin in its submission intent. */
    readonly intentOrigin?: TurnOrigin;
    /** Who started the input; a runtime-started input without an origin fails closed. */
    readonly inputSource?: string;
  } | undefined,
): TurnOrigin {
  if (options?.turnOrigin && options.turnOrigin !== "human-interactive") return options.turnOrigin;
  if (options?.intentOrigin && options.intentOrigin !== "human-interactive") return options.intentOrigin;
  if (options?.automationId?.trim() || options?.queryId?.trim().startsWith("automation-")) return "routine-cron";
  if (runtime.config.subagentContext || runtime.config.taskType === "subagent_child") return "subagent";
  // A workflow actor has the origin of the parent turn that started its run; unknown fails closed.
  if (ACTOR_TASK_TYPES.has(runtime.config.taskType ?? "")) return runtime.config.parentTurnOrigin ?? "automatic";
  if (options?.inputSource && RUNTIME_STARTED_INPUT_SOURCES.has(options.inputSource) && options.turnOrigin !== "human-interactive") {
    return "automatic";
  }
  return "human-interactive";
}

/** The refusal for raising `from` to `to` during the active unattended turn, or undefined. */
export function unattendedModeRaiseRefusal(
  runtime: Pick<AgentRuntimeInternal, "activeTurn">,
  from: string | undefined,
  to: string | undefined,
): string | undefined {
  const origin = activeUnattendedTurnOrigin(runtime);
  if (!origin) return undefined;
  const verdict = evaluateUnattendedModeRaise(origin, { from, to });
  return verdict.allowed ? undefined : verdict.reason;
}

/** Throws PermissionDenied when the active unattended turn would be raised to Full access. */
export function assertUnattendedModeRaiseAllowed(
  runtime: Pick<AgentRuntimeInternal, "activeTurn">,
  from: string | undefined,
  to: string | undefined,
): void {
  const reason = unattendedModeRaiseRefusal(runtime, from, to);
  if (!reason) return;
  throw createCoreError(CoreErrorType.PermissionDenied, reason, {
    context: { ruleId: "unattended_turn.capability_lock", from, to },
    recoverable: false,
    retryable: false,
  });
}

/** A steer or guide intent without its raise to Full access during an unattended turn (logged). */
export function withoutUnattendedModeRaise<T extends { readonly mode?: string }>(
  runtime: Pick<AgentRuntimeInternal, "activeTurn" | "config" | "logger">,
  intent: T | undefined,
): T | undefined {
  if (!intent?.mode) return intent;
  const reason = unattendedModeRaiseRefusal(runtime, runtime.config.mode, intent.mode);
  if (!reason) return intent;
  runtime.logger?.warn?.("Full access raise dropped from a guide during an unattended turn", {
    event: "runtime.unattended_mode_latch.guide_dropped",
    module: "core.runtime",
    mode: intent.mode,
  });
  const { mode: _dropped, ...rest } = intent;
  return rest as T;
}
