/**
 * Secure Enclave SSH keys (specs/ssh-agent-secure-enclave-v153-row-1155.md): the Settings commands and
 * what Main answers. Public facts only; private keys never leave the Secure Enclave.
 */

export type SshSecureEnclaveKeyAction = { action: "list" } | { action: "generate" };

/** A Secure Enclave SSH identity as Settings shows it. */
export interface SshSecureEnclaveKey {
  id: string;
  comment: string;
  /** `SHA256:` fingerprint, as `ssh-keygen -l` prints it. */
  fingerprint: string;
  /** The full `ecdsa-sha2-nistp256 <base64> <comment>` line for `authorized_keys`. */
  publicKey: string;
}

interface SshSecureEnclaveState {
  /** This Mac can run the agent and the helper is part of this installation. */
  supported: boolean;
  running: boolean;
  /** Creating a key is possible now (Secure Enclave and an enrolled Touch ID). */
  canCreate: boolean;
  socketPath: string;
  /** Why keys cannot be created now, when they cannot. */
  notice?: string;
}

export type SshSecureEnclaveKeysResult =
  | (SshSecureEnclaveState & { ok: true; action: "list"; supported: true; running: true; keys: SshSecureEnclaveKey[] })
  | (SshSecureEnclaveState & { ok: true; action: "generate"; supported: true; running: true; key: SshSecureEnclaveKey; keys: SshSecureEnclaveKey[] })
  | (SshSecureEnclaveState & { ok: false; action: "list" | "generate"; error: string });

/** Validates a renderer request at the IPC boundary; anything else is refused. */
export function parseSshSecureEnclaveKeyAction(value: unknown): SshSecureEnclaveKeyAction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const keys = Object.keys(value);
  const action = (value as { action?: unknown }).action;
  if (keys.length !== 1 || (action !== "list" && action !== "generate")) return null;
  return { action };
}

/** The ~/.ssh/config lines Settings shows for the Secure Enclave agent (the user replaces the example host); Orvlet never writes them. */
export function sshSecureEnclaveConfigLines(socketPath: string, home: string | undefined): string {
  const path = home && socketPath.startsWith(`${home}/`) ? `~${socketPath.slice(home.length)}` : socketPath;
  return `Host server.example.com\n  IdentityAgent ${path.includes(" ") ? `"${path}"` : path}`;
}
