import { randomUUID } from "node:crypto";
import { HostResponseTypes } from "@orvlet/shared/channels";
import {
  hostCredentialCipherRequestSchema,
  type HostCredentialCipherRequest,
  type HostCredentialCipherResult,
} from "@orvlet/shared/validation";
import type { CredentialEncryptionPort } from "@orvlet/services/credential/credentialEncryption";

const UNAVAILABLE =
  "OS credential storage is unavailable. Unlock your system keychain or configure an OS secret store, then try again.";

/** Each Host owns request correlation. Main only transforms a value; it never owns records. */
export function createCredentialMainBridge(options: {
  postToMain(message: HostCredentialCipherRequest): void;
  timeoutMs?: number;
}): CredentialEncryptionPort & {
  handleResult(message: HostCredentialCipherResult): void;
  dispose(): void;
} {
  const pending = new Map<string, {
    resolve(value: string): void;
    reject(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  let disposed = false;
  const request = (operation: "encrypt" | "decrypt", value: string): Promise<string> => {
    if (disposed) return Promise.reject(new Error(UNAVAILABLE));
    const requestId = randomUUID();
    const message = hostCredentialCipherRequestSchema.parse({
      type: HostResponseTypes.CredentialCipherRequest, requestId, operation, value,
    });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        reject(new Error(UNAVAILABLE));
      }, options.timeoutMs ?? 60_000);
      pending.set(requestId, { resolve, reject, timer });
      try { options.postToMain(message); }
      catch {
        pending.delete(requestId);
        clearTimeout(timer);
        reject(new Error(UNAVAILABLE));
      }
    });
  };
  return {
    encrypt: (value) => request("encrypt", value),
    decrypt: (value) => request("decrypt", value),
    handleResult(message) {
      const entry = pending.get(message.requestId);
      if (!entry) return;
      pending.delete(message.requestId);
      clearTimeout(entry.timer);
      if (message.ok && message.value !== undefined) entry.resolve(message.value);
      else entry.reject(new Error(UNAVAILABLE));
    },
    dispose() {
      disposed = true;
      for (const entry of pending.values()) {
        clearTimeout(entry.timer);
        entry.reject(new Error(UNAVAILABLE));
      }
      pending.clear();
    },
  };
}
