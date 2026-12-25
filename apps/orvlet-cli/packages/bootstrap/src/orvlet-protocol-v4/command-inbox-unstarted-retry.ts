// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import {
  UNSTARTED_RUN_RETRY_COMMAND_TYPE,
  UNSTARTED_RUN_RETRY_VERSION,
  type UnstartedRunRetrySnapshot,
} from "@orvlet/core";
import { parseCommandEnvelope, type CommandAck, type CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import type { CommandInboxHost, UnstartedRunRetry } from "./command-inbox-types.js";

/**
 * Retry-once admission of an accepted run that never started (specs/interrupted-turns.md,
 * "Accepted runs that never started", row 3177). The CommandInbox calls these inside its gates; the
 * durable claim itself belongs to the session owner (`claimUnstartedRunRetry`).
 */

/**
 * The only payload fields a retried message may carry. Every other field has its own owner,
 * reservation or secret, or a decision confirmed against state that is gone after a restart.
 */
const RETRYABLE_PAYLOAD_FIELDS: ReadonlySet<string> = new Set([
  "text",
  "attachments",
  "requestedDelivery",
  "sendNowMode",
  "modelSelection",
  "mode",
  "planEnabled",
  "useModelCardDefaults",
  "automationId",
  "toolDisallowlist",
  "runPrincipal",
  "turnOrigin",
  "browserAmbientContext",
]);

/** Whether a validated `sendText` payload can be reproduced exactly from a stored copy. */
export function isRetryableSendTextPayload(payload: unknown): payload is Record<string, unknown> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const fields = payload as Record<string, unknown>;
  for (const [name, value] of Object.entries(fields)) {
    if (value !== undefined && !RETRYABLE_PAYLOAD_FIELDS.has(name)) return false;
  }
  return fields.requestedDelivery === undefined || fields.requestedDelivery === "startNow";
}

/**
 * The `sendText` payload a command's input can be retried with, or null. A message is retried as
 * itself. The first message of a new task (`createSession` with `firstInput`) is retried as a
 * message to the task it created: its fields are a subset of the retryable ones, and the task and
 * its configuration already exist.
 */
function retryPayloadOf(envelope: CommandEnvelope): Record<string, unknown> | null {
  if (envelope.type === UNSTARTED_RUN_RETRY_COMMAND_TYPE) {
    return envelope.sessionId !== null && isRetryableSendTextPayload(envelope.payload) ? envelope.payload : null;
  }
  if (envelope.type === "createSession") {
    const firstInput = (envelope.payload as { firstInput?: unknown } | null)?.firstInput;
    return isRetryableSendTextPayload(firstInput) ? firstInput : null;
  }
  return null;
}

/** The snapshot stored with the durable input at admission, or null when the command gets none. */
export function unstartedRunRetrySnapshot(
  envelope: CommandEnvelope,
  owner: { branchGeneration: number; workspaceKey: string },
): UnstartedRunRetrySnapshot | null {
  const retryPayload = retryPayloadOf(envelope);
  if (!retryPayload) return null;
  if (!Number.isSafeInteger(owner.branchGeneration) || owner.branchGeneration < 0) return null;
  if (owner.workspaceKey.trim().length === 0) return null;
  return {
    v: UNSTARTED_RUN_RETRY_VERSION,
    commandId: envelope.commandId,
    clientId: envelope.clientId,
    branchGeneration: owner.branchGeneration,
    workspaceKey: owner.workspaceKey,
    // Dropping undefined keeps the stored copy equal to what a JSON round trip returns.
    payload: Object.fromEntries(Object.entries(retryPayload).filter(([, value]) => value !== undefined)),
  };
}

function refusal(commandId: string, reasonCode: string, revisionAtDecision: number, message?: string): CommandAck {
  return { commandId, status: "rejected", reasonCode, ...(message ? { message } : {}), revisionAtDecision };
}

export function unstartedRunRetryMismatch(retry: UnstartedRunRetry): CommandAck {
  return refusal(
    typeof retry?.commandId === "string" ? retry.commandId : "",
    "retry.identityMismatch",
    0,
    "The stored command does not match the run it was stored for.",
  );
}

/**
 * The stored command as an admissible envelope, or null when it is not exactly the run named by the
 * identity. It carries the proposing run's log epoch, so the inbox's owner fence answers a retry
 * proposed by an earlier run of the task as stale.
 */
export function unstartedRunRetryEnvelope(
  retry: UnstartedRunRetry,
  queueItemIdForCommand: (commandId: string) => string,
): CommandEnvelope | null {
  if (typeof retry.logEpoch !== "string" || retry.logEpoch.trim().length === 0) return null;
  if (!Number.isSafeInteger(retry.admittedSequence) || !Number.isFinite(retry.admittedAt)) return null;
  const parsed = parseCommandEnvelope(retry.command);
  if (!parsed.ok) return null;
  const envelope = parsed.envelope;
  if (
    envelope.type !== UNSTARTED_RUN_RETRY_COMMAND_TYPE ||
    envelope.sessionId === null ||
    envelope.sessionId !== retry.sessionId ||
    envelope.commandId !== retry.commandId ||
    retry.queueItemId !== queueItemIdForCommand(envelope.commandId) ||
    !isRetryableSendTextPayload(envelope.payload)
  ) {
    return null;
  }
  return { ...envelope, baseLogEpoch: retry.logEpoch };
}

/**
 * Asks the session owner to spend the one retry. Null means claimed; an ack means refused. An owner
 * that cannot be asked, or that fails, refuses: nothing is retried on a guess.
 */
export async function claimUnstartedRunRetry(
  host: CommandInboxHost,
  retry: UnstartedRunRetry,
  revisionAtDecision: number,
): Promise<CommandAck | null> {
  if (!host.claimUnstartedRunRetry) {
    return refusal(retry.commandId, "retry.notOwner", revisionAtDecision, "This agent cannot claim a retry.");
  }
  try {
    const claim = await host.claimUnstartedRunRetry(retry);
    if (claim.verdict === "claimed") return null;
    return refusal(retry.commandId, claim.reasonCode, revisionAtDecision, claim.message);
  } catch (error) {
    return refusal(
      retry.commandId,
      "retry.notOwner",
      revisionAtDecision,
      `The retry could not be claimed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}
