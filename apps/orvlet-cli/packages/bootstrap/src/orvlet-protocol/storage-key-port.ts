// Encrypted local storage (specs/encrypted-storage.md): the session store asks the owning Host for
// the storage key over the agent's private stdio pipe, once per key id. The key stays in memory.
import { randomUUID } from "node:crypto";
import { orvletProtocolMethods } from "@orvlet/shared";
import {
  storageKeyResponseSchema,
  type StorageKey,
} from "@orvlet/shared/storage-encryption";
import type { OrvletProtocolAgentServerContext } from "./server-types.js";

const STORAGE_KEY_TIMEOUT_MS = 20_000;

export function createProtocolStorageKeyProvider(
  context: Pick<OrvletProtocolAgentServerContext, "requestClient">,
): (keyId: string) => Promise<StorageKey | undefined> {
  return async (keyId) => {
    try {
      const result = await context.requestClient(
        orvletProtocolMethods.interactionRequestStorageKey,
        { requestId: `storage-key:${randomUUID()}`, keyId },
        storageKeyResponseSchema,
        { timeoutMs: STORAGE_KEY_TIMEOUT_MS },
      );
      if (!result.ok || result.keyId !== keyId) return undefined;
      const key = Buffer.from(result.key, "base64");
      return key.length === 32 ? { keyId, key } : undefined;
    } catch {
      // An older Host, a closed pipe or a missing key: the store then refuses sealed data.
      return undefined;
    }
  };
}
