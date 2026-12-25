/** Touch ID for SSH keys (specs/touch-id-ssh-auth.md): what Settings shows about the gating agent. */
export interface SshTouchIdAgentStatus {
  /** macOS: the gating agent can run here. */
  supported: boolean;
  /** Touch ID can prompt right now (a sensor, an enrolled finger, not locked after failed attempts). */
  touchIdAvailable: boolean;
  running: boolean;
  /** Where the gating agent listens (for IdentityAgent or SSH_AUTH_SOCK). */
  socketPath: string;
  /** The outcome of the latest signature that needed Touch ID, when there was one this run. */
  lastOutcome?: SshTouchIdOutcome;
  error?: string;
}

/** How a signature request through the gate ended (logged with the fingerprint, never the key). */
export type SshTouchIdOutcome = "approved" | "declined" | "unavailable" | "timed out" | "cancelled" | "ordinary key";

/** Every key needs Touch ID, or only the listed fingerprints (specs/touch-id-ssh-auth.md, "Which keys"). */
export type SshTouchIdKeyScope = "all" | "selected";

export const SSH_TOUCH_ID_MAX_SELECTED_KEYS = 64;
/** `SHA256:` and the unpadded base64 of a SHA-256 digest, as `ssh-add -l` prints it. */
export const SSH_KEY_FINGERPRINT_PATTERN = /^SHA256:[A-Za-z0-9+/]{43}$/u;

/** A key of the upstream agent as Settings lists it: public facts only. */
export interface SshAgentKeySummary {
  fingerprint: string;
  /** The key type from its public blob (`ssh-ed25519`, `ecdsa-sha2-nistp256`, `ssh-rsa`, ...). */
  type: string;
  comment: string;
  requiresTouchId: boolean;
}

export interface SshAgentKeyList {
  keys: SshAgentKeySummary[];
  /** Listed fingerprints that the upstream agent does not hold now. */
  missing: string[];
  error?: string;
}

/** Whether a signature with this key needs Touch ID under the saved scope. */
export function sshKeyRequiresTouchId(
  fingerprint: string,
  scope: SshTouchIdKeyScope | undefined,
  selected: readonly string[] | undefined,
): boolean {
  if (scope !== "selected") return true;
  return (selected ?? []).includes(fingerprint);
}

/** The ~/.ssh/config lines Settings shows; Orvlet never writes them. */
export function sshTouchIdAgentConfigLines(socketPath: string, home: string | undefined): string {
  const path = home && socketPath.startsWith(`${home}/`) ? `~${socketPath.slice(home.length)}` : socketPath;
  return `Host *\n  IdentityAgent ${path.includes(" ") ? `"${path}"` : path}`;
}

/** Main exports this while the gate runs; Orvlet's spawned commands then use the gate (specs/touch-id-ssh-auth.md). */
export const SSH_AUTH_SOCK_GATE_ENV = "ORVLET_SSH_AUTH_SOCK_GATE";

/**
 * A Local Host's prepared environment patch with the gate's current state applied, at the moment the
 * Host starts (specs/touch-id-ssh-auth.md): gate on → `SSH_AUTH_SOCK` is the gate; gate off → a
 * prepared value that points at the gate becomes Main's own agent again (or is removed).
 */
export function applySshAuthSockGate(
  patch: Readonly<Record<string, string>>,
  env: Readonly<Record<string, string | undefined>>,
  gateSocketPath: string,
): Record<string, string> {
  const gate = gatedSshAuthSock(env);
  if (gate) return { ...patch, SSH_AUTH_SOCK: gate, [SSH_AUTH_SOCK_GATE_ENV]: gate };
  const result: Record<string, string> = { ...patch };
  delete result[SSH_AUTH_SOCK_GATE_ENV];
  const prepared = result.SSH_AUTH_SOCK;
  if (prepared !== undefined && (prepared === gateSocketPath || prepared === patch[SSH_AUTH_SOCK_GATE_ENV])) {
    const own = env.SSH_AUTH_SOCK?.trim();
    if (own && own !== gateSocketPath) result.SSH_AUTH_SOCK = own;
    else delete result.SSH_AUTH_SOCK;
  }
  return result;
}

/** The gate's socket when Orvlet's gate is on for this environment, else undefined. */
export function gatedSshAuthSock(env: Readonly<Record<string, string | undefined>>): string | undefined {
  const value = env[SSH_AUTH_SOCK_GATE_ENV]?.trim();
  return value && value.startsWith("/") ? value : undefined;
}
