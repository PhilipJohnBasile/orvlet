import {
  EncryptedStorageLockedError,
  escapeStoragePlaintext,
  openStoredValue,
  sealStorageValue,
  storageAad,
} from "@orvlet/shared/storage-encryption";
import type { DatabaseSync } from "node:sqlite";
import { hostStorageKey, readTaskStorageGuard } from "#src/encryptedStorage/taskIndexCipher.js";

export const CROSS_SESSION_MESSAGE_LIMIT = 8_000;
export const CROSS_SESSION_INBOX_LIMIT = 50;
export const CROSS_SESSION_RECEIPT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export type CrossSessionInboundPolicy = "accept" | "hold" | "refuse";
export type CrossSessionMessageState = "held" | "dispatch_pending" | "dispatched" | "refused";

export interface CrossSessionMessagePayload {
  fromTaskId: string;
  fromTaskTitle?: string;
  content: string;
}

export interface CrossSessionPendingMessage extends CrossSessionMessagePayload {
  messageId: string;
  createdAt: number;
}

const MESSAGE_TABLE = "task_cross_session_messages";

function messageAad(workspaceKey: string, taskId: string, messageId: string): string {
  return storageAad(MESSAGE_TABLE, "payload", [workspaceKey, taskId, messageId]);
}

export function sealCrossSessionMessagePayload(
  database: DatabaseSync,
  workspaceKey: string,
  taskId: string,
  messageId: string,
  payload: CrossSessionMessagePayload,
): Buffer {
  const plaintext = JSON.stringify(payload);
  const guard = readTaskStorageGuard(database);
  if (guard.mode !== "encrypted") return Buffer.from(escapeStoragePlaintext(plaintext), "utf8");
  const key = guard.keyId ? hostStorageKey(guard.keyId) : undefined;
  if (!key) throw new EncryptedStorageLockedError();
  return Buffer.from(sealStorageValue(key, messageAad(workspaceKey, taskId, messageId), plaintext), "utf8");
}

export function openCrossSessionMessagePayload(
  workspaceKey: string,
  taskId: string,
  messageId: string,
  payload: string | Uint8Array,
): CrossSessionMessagePayload {
  const stored = typeof payload === "string" ? payload : Buffer.from(payload).toString("utf8");
  const plaintext = openStoredValue(stored, messageAad(workspaceKey, taskId, messageId), hostStorageKey);
  let value: unknown;
  try {
    value = JSON.parse(plaintext);
  } catch {
    throw new Error("The held task message is damaged and cannot be read.");
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("The held task message is damaged and cannot be read.");
  }
  const record = value as Record<string, unknown>;
  if (
    typeof record.fromTaskId !== "string" ||
    typeof record.content !== "string" ||
    record.content.length === 0 ||
    record.content.length > CROSS_SESSION_MESSAGE_LIMIT ||
    (record.fromTaskTitle !== undefined && typeof record.fromTaskTitle !== "string")
  ) {
    throw new Error("The held task message is damaged and cannot be read.");
  }
  return {
    fromTaskId: record.fromTaskId,
    ...(typeof record.fromTaskTitle === "string" ? { fromTaskTitle: record.fromTaskTitle } : {}),
    content: record.content,
  };
}
