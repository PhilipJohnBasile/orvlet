// SPDX-License-Identifier: Apache-2.0
// Structural capability attenuation for unattended turns (specs/dec-2026-audit-council-upgrades.md,
// ledger row #3453): blocks git push/merge/tag and gh pr merge/release create in unattended runs
// before any allow rule or execution port runs.

import { TERMINAL_WRITE_TOOL_NAME } from "@orvlet/contracts";
import { APP_CONTROL_TOOL_NAMES } from "@orvlet/shared";
import {
  evaluateUnattendedModeRaise,
  evaluateUnattendedTurnCapability,
  type TurnOrigin,
} from "@orvlet/shared/dec2026-audit-hardening";
import { isShellPolicyToolName } from "./shell-policy-subject.js";

export const UNATTENDED_CAPABILITY_LOCK_RULE_ID = "unattended_turn.capability_lock";

export interface UnattendedCapabilityRefusal {
  readonly kind: "refuse";
  readonly reason: string;
}

/**
 * Resolves the effective turn origin for capability attenuation from live execution context.
 * Unattended origins (`routine-cron`, `remote-bridge`, `subagent`) apply even when the session's
 * permission broker is interactive (e.g. a cron turn bound to an existing interactive session).
 */
export function resolveToolTurnOrigin(input: {
  readonly turnOrigin?: TurnOrigin;
  readonly automationTurn?: boolean;
  readonly runtimeScope?: string;
  readonly brokerUnattended?: boolean;
}): TurnOrigin {
  if (input.turnOrigin && input.turnOrigin !== "human-interactive") {
    return input.turnOrigin;
  }
  if (input.automationTurn === true) return "routine-cron";
  if (input.runtimeScope === "subagent") return "subagent";
  if (input.brokerUnattended === true) return "routine-cron";
  return "human-interactive";
}

function extractShellCommandText(toolName: string, input: unknown): string | undefined {
  if (!isShellPolicyToolName(toolName) || !input || typeof input !== "object") return undefined;
  const record = input as Record<string, unknown>;
  const raw = toolName === TERMINAL_WRITE_TOOL_NAME ? record.input : record.command;
  return typeof raw === "string" && raw.trim().length > 0 ? raw : undefined;
}

/**
 * Evaluates structural capability attenuation for unattended shell/terminal tool calls.
 * Returns a refusal when an unattended turn attempts git push/merge/tag or gh merge/release.
 */
export function evaluateUnattendedShellGuard(input: {
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly unattended?: boolean;
  readonly origin?: TurnOrigin;
}): UnattendedCapabilityRefusal | undefined {
  const effectiveOrigin: TurnOrigin =
    input.origin ?? (input.unattended ? "routine-cron" : "human-interactive");
  if (effectiveOrigin === "human-interactive") return undefined;
  const commandText = extractShellCommandText(input.toolName, input.toolInput);
  if (!commandText) return undefined;
  const verdict = evaluateUnattendedTurnCapability(effectiveOrigin, {
    kind: "shell",
    commandText,
  });
  if (verdict.allowed) return undefined;
  return { kind: "refuse", reason: verdict.reason };
}

/**
 * YOLO latch at the executor (specs/dec-2026-audit-council-upgrades.md): an unattended turn cannot
 * switch another task to Full access through `app_set_task_config`.
 */
export function evaluateUnattendedFullAccessSwitchGuard(input: {
  readonly toolName: string;
  readonly toolInput: unknown;
  readonly origin: TurnOrigin;
}): UnattendedCapabilityRefusal | undefined {
  if (input.origin === "human-interactive" || input.toolName !== APP_CONTROL_TOOL_NAMES.setTaskConfig) return undefined;
  const record = input.toolInput && typeof input.toolInput === "object" ? (input.toolInput as Record<string, unknown>) : {};
  const mode = typeof record.mode === "string" ? record.mode : undefined;
  const verdict = evaluateUnattendedModeRaise(input.origin, { from: undefined, to: mode });
  return verdict.allowed ? undefined : { kind: "refuse", reason: verdict.reason };
}
