// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import type { SessionInputRecord } from "../deps.js";

/**
 * Accepted runs that never started (specs/interrupted-turns.md, row 3177). A message that was
 * durably admitted (`session_input`, status `admitted`, delivery `startNow`) and whose agent ended
 * before its turn started is retried once through CommandInbox admission. This module only says
 * which records are candidates; it reads the record and decides nothing else. The restart sweeps
 * leave a candidate `admitted`, and the session owner claims or discards it.
 */

/** Key of the retry snapshot inside a `session_input` payload. */
export const UNSTARTED_RUN_RETRY_PAYLOAD_KEY = "unstartedRunRetry";
export const UNSTARTED_RUN_RETRY_VERSION = 1;
/** The command a retry is admitted as. */
export const UNSTARTED_RUN_RETRY_COMMAND_TYPE = "sendText";
/**
 * Commands whose durable input may carry a snapshot: a message, and the first message of a new
 * task (`createSession` with `firstInput`), which is the same input in a task that already exists.
 */
export const UNSTARTED_RUN_RETRY_SOURCE_COMMAND_TYPES: ReadonlySet<string> = new Set(["sendText", "createSession"]);

/** The snapshot the admitting agent stores with the record. */
export interface UnstartedRunRetrySnapshot {
  v: typeof UNSTARTED_RUN_RETRY_VERSION;
  commandId: string;
  clientId: string;
  /** The task's branch generation at admission. */
  branchGeneration: number;
  /** `workspaceIdentity?.trim() || workspacePath` at admission. */
  workspaceKey: string;
  /** The validated `sendText` payload to retry with (for a first input, its `firstInput`), unchanged. */
  payload: Record<string, unknown>;
}

export interface UnstartedRunRetryCandidate {
  commandId: string;
  /** The durable input id, `queue_<commandId>`. */
  queueItemId: string;
  clientId: string;
  /** Assigned by the store when the record was first written; never changes. */
  admittedSequence: number;
  admittedAt: number;
  branchGeneration: number;
  workspaceKey: string;
  payload: Record<string, unknown>;
}

function plainObject(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

/**
 * The retry candidate a durable input record describes, or null. A record that disagrees with its
 * own snapshot cannot be reproduced exactly and keeps the existing restart rule (discarded).
 */
export function unstartedRunRetryCandidate(record: SessionInputRecord): UnstartedRunRetryCandidate | null {
  if (record.status !== "admitted" || record.delivery !== "startNow") return null;
  if (record.kind !== UNSTARTED_RUN_RETRY_COMMAND_TYPE) return null;
  const payload = record.payload as Record<string, unknown>;
  if (typeof payload.sourceCommandType !== "string") return null;
  if (!UNSTARTED_RUN_RETRY_SOURCE_COMMAND_TYPES.has(payload.sourceCommandType)) return null;
  const snapshot = plainObject(payload[UNSTARTED_RUN_RETRY_PAYLOAD_KEY]);
  if (!snapshot || snapshot.v !== UNSTARTED_RUN_RETRY_VERSION) return null;
  const { commandId, clientId, branchGeneration, workspaceKey } = snapshot;
  if (typeof commandId !== "string" || commandId.length === 0) return null;
  if (record.id !== `queue_${commandId}`) return null;
  if (typeof clientId !== "string") return null;
  if (typeof branchGeneration !== "number" || !Number.isSafeInteger(branchGeneration) || branchGeneration < 0) return null;
  if (typeof workspaceKey !== "string" || workspaceKey.trim().length === 0) return null;
  const command = plainObject(snapshot.payload);
  if (!command || typeof command.text !== "string" || command.text !== payload.text) return null;
  for (const intent of [plainObject(payload.intent), plainObject(payload.conversationInputIntent)]) {
    if (!intent) continue;
    if (intent.sourceCommandId !== undefined && intent.sourceCommandId !== commandId) return null;
    if (intent.queueItemId !== undefined && intent.queueItemId !== record.id) return null;
  }
  return {
    commandId,
    queueItemId: record.id,
    clientId,
    admittedSequence: record.admittedSequence,
    admittedAt: record.time.created,
    branchGeneration,
    workspaceKey,
    payload: command,
  };
}
