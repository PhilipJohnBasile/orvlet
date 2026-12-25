import type { ConnectConfig } from "ssh2";

export const SSH_READY_TIMEOUT_MS = 60_000;
export const SSH_KEEPALIVE_INTERVAL_MS = 15_000;
export const SSH_KEEPALIVE_COUNT_MAX = 3;

interface SSHConnectConfigInput {
  host: string;
  port?: number;
  username: string;
  privateKey?: string | Buffer;
  passphrase?: string;
  password?: string;
  agent?: string;
  /** Forward the local SSH agent to sessions on this connection (opt-in; needs an agent). */
  forwardAgent?: boolean;
}

function isMissingPrivateKeyPassphraseMessage(message: string): boolean {
  return /encrypted .*private .*key detected, but no passphrase given/i.test(message);
}

function isInvalidPrivateKeyPassphraseMessage(message: string): boolean {
  return /(bad passphrase|key integrity check failed|unable to authenticate data)/i.test(message);
}

export function buildSSHConnectConfig(input: SSHConnectConfigInput): ConnectConfig {
  const hasPassword = typeof input.password === "string" && input.password.length > 0;

  // In password login scenarios, if SSH_AUTH_SOCK is unconditionally passed, ssh2 will first try the agent's public key.
  // Some hosts have a small MaxAuthTries; the public key phase exhausts the authentication attempts, causing even the correct password to fail to authenticate.
  // This is changed so the agent is only activated for "visible entry"; otherwise, in password mode, the agent is disabled by default.
  const resolvedAgent = input.agent ?? (hasPassword && !input.forwardAgent ? undefined : process.env["SSH_AUTH_SOCK"]);
  if (input.forwardAgent && !resolvedAgent) {
    throw new Error("Agent forwarding needs a running SSH agent (SSH_AUTH_SOCK is not set).");
  }

  return {
    host: input.host,
    port: input.port ?? 22,
    username: input.username,
    privateKey: input.privateKey,
    passphrase: input.passphrase,
    password: hasPassword ? input.password : undefined,
    agent: resolvedAgent,
    ...(input.forwardAgent ? { agentForward: true } : {}),
    // ssh2's default readyTimeout is 20s; weak public networks or servers can easily cause spurious timeouts.
    // Here, the manifest relaxes the connectivity timeout, giving genuinely slow connections a chance while allowing the error tolerance to remain consistent with the actual configuration.
    readyTimeout: SSH_READY_TIMEOUT_MS,
    // When SSH goes through NAT, a firewall, or the server silently interrupts the stdio channel, it may not close immediately.
    // Enable SSH-level keepalive so ssh2 proactively errors/closes after continuous no response, avoiding long-loading UI tasks.
    keepaliveInterval: SSH_KEEPALIVE_INTERVAL_MS,
    keepaliveCountMax: SSH_KEEPALIVE_COUNT_MAX,
    // Some of SSH The service is only open keyboard-interactive (challenge-response)and closed plain password.
    // After enabling tryKeyboard and interacting, the same password can cover such hosts, avoiding "command-line login succeeds, application authentication fails".
    tryKeyboard: hasPassword,
  };
}

export function createKeyboardInteractiveResponder(password?: string) {
  return (
    _name: string,
    _instructions: string,
    _lang: string,
    prompts: Array<{ prompt: string; echo: boolean }>,
    finish: (responses: string[]) => void,
  ) => {
    if (!password || prompts.length === 0) {
      finish([]);
      return;
    }

    finish(prompts.map(() => password));
  };
}

export function normalizeSSHConnectError(error: unknown): Error {
  if (
    typeof error === "object" &&
    error !== null &&
    "level" in error &&
    (error as { level?: string }).level === "client-authentication"
  ) {
    return new Error("SSH Certification failure: check the user name, password or private key configuration");
  }

  if (
    typeof error === "object" &&
    error !== null &&
    "level" in error &&
    (error as { level?: string }).level === "client-timeout"
  ) {
    return new Error(
      `SSH Connecting hands overtime: failing to ${SSH_READY_TIMEOUT_MS / 1000} Created in a second SSH Session, check the network, server SSH Service or terminal SSH Configuration Differences`,
    );
  }

  if (error instanceof Error) {
    // ssh2 returns different error strings for various private key formats (OpenSSH legacy/new, PPK).
    // Normalize error matching so missing or invalid passphrases yield clear, actionable user messages.
    if (isMissingPrivateKeyPassphraseMessage(error.message)) {
      return new Error("SSH Private Key Required Password: Detected Private Key Encrypted, but no Private Key Password is currently available");
    }
    if (isInvalidPrivateKeyPassphraseMessage(error.message)) {
      return new Error("SSH Private Key Password Error: Private Key cannot be disclosed, please check whether the private Key Password is correct");
    }
    return error;
  }

  if (typeof error === "string" && error.length > 0) {
    return new Error(error);
  }

  return new Error("SSH Connections fail");
}
