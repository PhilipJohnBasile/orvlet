// Main-owned lifecycle and Settings operations for the Secure Enclave SSH agent
// (specs/ssh-agent-secure-enclave-v153-row-1155.md).
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import {
  SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV,
  type SshSecureEnclaveKeyAction,
  type SshSecureEnclaveKeysResult,
} from "@orvlet/shared";
import type { SshSecureEnclaveAgent } from "./agent.js";
import { startSshSecureEnclaveAgent } from "./agent.js";
import { createSecureEnclaveNativeHelper, type SecureEnclaveNativeHelper } from "./nativeHelper.js";

// The Local Host reads this variable when an endpoint selects Secure Enclave forwarding.
export { SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV };

export type SecureEnclaveKeyAction = SshSecureEnclaveKeyAction;
export type SecureEnclaveKeysResult = SshSecureEnclaveKeysResult;

export const SSH_SECURE_ENCLAVE_UNSUPPORTED = "Secure Enclave SSH keys need a Mac with Apple silicon and Touch ID.";
export const SSH_SECURE_ENCLAVE_HELPER_MISSING = "The Secure Enclave SSH helper is not part of this installation.";
export const SSH_SECURE_ENCLAVE_NO_ENCLAVE = "This Mac has no Secure Enclave that Orvlet can use.";
export const SSH_SECURE_ENCLAVE_NO_TOUCH_ID =
  "Touch ID is not available on this Mac right now, so new keys cannot be created and existing keys cannot sign. Enroll a finger in System Settings → Touch ID & Password, or unlock Touch ID with your Mac password.";

export interface SshSecureEnclaveAgentController {
  readonly socketPath: string;
  start(): Promise<void>;
  /** Whether the agent listens now (after `start` settled). */
  running(): boolean;
  manage(request: SecureEnclaveKeyAction): Promise<SecureEnclaveKeysResult>;
  close(): Promise<void>;
}

export function createSshSecureEnclaveAgentController(options: {
  socketPath: string;
  helperPath: string | null;
  /** Absolute folder of the key files; required when `helper` is not given. */
  keyDirectory?: string;
  supported: boolean;
  helper?: SecureEnclaveNativeHelper;
  helperEnv?: () => Record<string, string>;
  log?: (message: string) => void;
}): SshSecureEnclaveAgentController {
  const socketPath = options.socketPath;
  const helper =
    options.helper ??
    (options.helperPath && options.keyDirectory
      ? createSecureEnclaveNativeHelper({ executablePath: options.helperPath, keyDirectory: options.keyDirectory, extraEnv: options.helperEnv })
      : null);
  let agent: SshSecureEnclaveAgent | null = null;
  let error: string | null = null;
  let startPromise: Promise<void> | null = null;
  let disposed = false;

  const start = (): Promise<void> => {
    if (startPromise) return startPromise;
    startPromise = (async () => {
      if (disposed) throw new Error("The Secure Enclave SSH agent is closed.");
      if (!options.supported) {
        error = SSH_SECURE_ENCLAVE_UNSUPPORTED;
        delete process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV];
        return;
      }
      if (!helper) {
        error = SSH_SECURE_ENCLAVE_HELPER_MISSING;
        delete process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV];
        return;
      }
      if (options.helperPath) {
        try {
          await access(options.helperPath, constants.X_OK);
        } catch {
          error = SSH_SECURE_ENCLAVE_HELPER_MISSING;
          delete process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV];
          return;
        }
      }
      try {
        agent = await startSshSecureEnclaveAgent({ socketPath, helper });
        if (disposed) {
          await agent.close();
          agent = null;
          return;
        }
        process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV] = socketPath;
        error = null;
      } catch (startError) {
        error = startError instanceof Error ? startError.message : "The Secure Enclave SSH agent could not start.";
        delete process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV];
        options.log?.("[ssh-secure-enclave] local agent startup failed");
      }
    })();
    return startPromise;
  };

  /** Whether keys can be created now, and why not; asks the helper, which shows nothing. */
  const creationState = async (): Promise<{ canCreate: boolean; notice?: string }> => {
    if (!helper?.availability) return { canCreate: true };
    try {
      const availability = await helper.availability();
      if (!availability.secureEnclave) return { canCreate: false, notice: SSH_SECURE_ENCLAVE_NO_ENCLAVE };
      if (!availability.biometry) return { canCreate: false, notice: SSH_SECURE_ENCLAVE_NO_TOUCH_ID };
      return { canCreate: true };
    } catch (availabilityError) {
      return { canCreate: false, notice: availabilityError instanceof Error ? availabilityError.message.slice(0, 300) : SSH_SECURE_ENCLAVE_HELPER_MISSING };
    }
  };

  const unavailable = (action: SecureEnclaveKeyAction["action"]): SecureEnclaveKeysResult => ({
    ok: false,
    action,
    supported: options.supported && helper !== null && error !== SSH_SECURE_ENCLAVE_HELPER_MISSING,
    running: false,
    canCreate: false,
    socketPath,
    error: error ?? "The Secure Enclave SSH agent is unavailable.",
  });

  return {
    socketPath,
    start,
    running: () => agent !== null,
    async manage(request) {
      await start();
      if (!agent) return unavailable(request.action);
      const state = await creationState();
      try {
        if (request.action === "list") {
          return { ok: true, action: "list", supported: true, running: true, socketPath, ...state, keys: await agent.listKeys() };
        }
        if (!state.canCreate) {
          return { ok: false, action: "generate", supported: true, running: true, socketPath, ...state, error: state.notice ?? SSH_SECURE_ENCLAVE_NO_TOUCH_ID };
        }
        const key = await agent.generateKey();
        const keys = await agent.listKeys();
        return { ok: true, action: "generate", supported: true, running: true, socketPath, ...state, key, keys };
      } catch (operationError) {
        const message = operationError instanceof Error ? operationError.message.slice(0, 300) : "The Secure Enclave key operation failed.";
        options.log?.(`[ssh-secure-enclave] ${request.action} operation failed`);
        return { ok: false, action: request.action, supported: true, running: true, socketPath, ...state, error: message };
      }
    },
    async close() {
      if (disposed) return;
      disposed = true;
      await startPromise?.catch(() => undefined);
      const running = agent;
      agent = null;
      if (process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV] === socketPath) delete process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV];
      await running?.close();
      await helper?.close();
    },
  };
}
