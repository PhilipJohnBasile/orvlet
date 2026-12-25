// Touch ID for SSH keys (specs/touch-id-ssh-auth.md): the gate's lifecycle, key scope and Touch ID
// availability, without Electron. sshTouchIdAgentMain.ts binds it to systemPreferences and IPC.
import {
  SSH_AUTH_SOCK_GATE_ENV,
  sshKeyRequiresTouchId,
  type SshAgentKeyList,
  type SshTouchIdAgentStatus,
  type SshTouchIdKeyScope,
  type SshTouchIdOutcome,
} from "@orvlet/shared";
import {
  listSshAgentIdentities,
  startSshTouchIdAgent,
  type SshApprovalResult,
  type SshTouchIdAgent,
  type SshTouchIdAgentOptions,
} from "./sshTouchIdAgent.js";

/** The system's Touch ID: Electron's `systemPreferences` in the app, a fake in tests. */
export interface TouchIdPort {
  /** True while Touch ID can prompt (LocalAuthentication `canEvaluatePolicy`); shows nothing. */
  canPrompt(): boolean;
  /** Shows the system Touch ID sheet; resolves on success, rejects otherwise. */
  prompt(reason: string): Promise<void>;
}

type Logger = { info: (message: string) => void; warn: (message: string) => void };

export interface SshTouchIdGateControllerOptions {
  socketPath: string;
  /** The user's own agent (the `SSH_AUTH_SOCK` Main inherited); empty when none is running. */
  upstreamPath: string;
  platform: NodeJS.Platform;
  touchId: TouchIdPort;
  logger: Logger;
  /** The environment Main's later child processes inherit (process.env in the app). */
  env: Record<string, string | undefined>;
  start?: (options: SshTouchIdAgentOptions) => Promise<SshTouchIdAgent>;
  gateTimeoutMs?: number;
}

export function createSshTouchIdGateController(options: SshTouchIdGateControllerOptions) {
  const start = options.start ?? startSshTouchIdAgent;
  const supported = options.platform === "darwin";
  let agent: SshTouchIdAgent | null = null;
  let error: string | null = null;
  let lastOutcome: SshTouchIdOutcome | undefined;
  let scope: SshTouchIdKeyScope = "all";
  let selected: readonly string[] = [];
  let chain: Promise<void> = Promise.resolve();

  const touchIdAvailable = (): boolean => {
    try {
      return options.touchId.canPrompt();
    } catch {
      return false;
    }
  };

  const approve = async ({ fingerprint, comment }: { fingerprint: string; comment?: string }): Promise<SshApprovalResult> => {
    // No prompt while Touch ID cannot prompt: the signature fails closed at once.
    if (!touchIdAvailable()) return "unavailable";
    try {
      await options.touchId.prompt(`sign with the SSH key ${comment ?? ""} (${fingerprint})`.replace(/\s+/gu, " "));
      return true;
    } catch {
      // A failed prompt while Touch ID can no longer prompt is the lockout case.
      return touchIdAvailable() ? "declined" : "unavailable";
    }
  };

  const apply = (enabled: boolean): Promise<void> => {
    chain = chain.then(async () => {
      if (!enabled || !supported) {
        const running = agent;
        agent = null;
        error = null;
        // Processes started from now on use their own agent again.
        delete options.env[SSH_AUTH_SOCK_GATE_ENV];
        await running?.close();
        return;
      }
      if (agent) return;
      if (!options.upstreamPath) {
        error = "No SSH agent is running for this session (SSH_AUTH_SOCK is not set).";
        return;
      }
      // The gate starts even while Touch ID cannot prompt: its signatures then fail closed, rather
      // than leaving Orvlet's own commands on the ungated agent for the whole run.
      try {
        agent = await start({
          socketPath: options.socketPath,
          upstreamPath: options.upstreamPath,
          approve,
          requiresApproval: (fingerprint) => sshKeyRequiresTouchId(fingerprint, scope, selected),
          onOutcome: (_fingerprint, outcome) => {
            if (outcome !== "ordinary key") lastOutcome = outcome;
          },
          ...(options.gateTimeoutMs ? { gateTimeoutMs: options.gateTimeoutMs } : {}),
          log: (message) => options.logger.info(message),
        });
        // Local Hosts, agents and commands started from now on sign through the gate.
        options.env[SSH_AUTH_SOCK_GATE_ENV] = options.socketPath;
        error = null;
      } catch (startError) {
        error = startError instanceof Error ? startError.message : String(startError);
        options.logger.warn(`[ssh-touch-id] ${error}`);
      }
    });
    return chain;
  };

  /** Applies to the next signature; the gate keeps running. */
  const setKeyScope = (nextScope: SshTouchIdKeyScope | undefined, keys: readonly string[] | undefined): void => {
    scope = nextScope === "selected" ? "selected" : "all";
    selected = [...(keys ?? [])];
  };

  const status = (): SshTouchIdAgentStatus => ({
    supported,
    touchIdAvailable: supported && touchIdAvailable(),
    running: agent !== null,
    socketPath: options.socketPath,
    ...(lastOutcome ? { lastOutcome } : {}),
    ...(error ? { error } : {}),
  });

  /** The upstream agent's public keys with whether each needs Touch ID now. Signs nothing. */
  const listKeys = async (): Promise<SshAgentKeyList> => {
    if (!options.upstreamPath) {
      return { keys: [], missing: [...selected], error: "No SSH agent is running for this session (SSH_AUTH_SOCK is not set)." };
    }
    try {
      const identities = await listSshAgentIdentities(options.upstreamPath);
      const held = new Set(identities.map((identity) => identity.fingerprint));
      return {
        keys: identities.map((identity) => ({
          ...identity,
          requiresTouchId: sshKeyRequiresTouchId(identity.fingerprint, scope, selected),
        })),
        missing: selected.filter((fingerprint) => !held.has(fingerprint)),
      };
    } catch {
      return { keys: [], missing: [...selected], error: "Orvlet could not read the list of keys from your SSH agent." };
    }
  };

  /** Resolves when every start or stop asked for so far has finished. */
  const settled = (): Promise<void> => chain;

  return { apply, setKeyScope, status, listKeys, settled, dispose: () => apply(false) };
}
