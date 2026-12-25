/**
 * Host key verification for every ssh2 client Orvlet opens (specs/ssh-host-key-verification.md).
 * The verdict is reached inside ssh2's hostVerifier, before authentication; a refusal ends the
 * handshake and surfaces as an SshHostKeyError whose message carries the structured problem.
 */
import { join } from "node:path";
import type { ConnectConfig } from "ssh2";
import {
  formatSshHostKeyErrorMessage,
  type SshConfirmedHostKey,
  type SshHostKeyProblem,
} from "@orvlet/shared";
import { SshKnownHosts } from "@orvlet/shared/node";

export class SshHostKeyError extends Error {
  readonly code = "SSH_HOST_KEY_REFUSED";
  constructor(readonly problem: SshHostKeyProblem) {
    super(formatSshHostKeyErrorMessage(problem));
    this.name = "SshHostKeyError";
  }
}

let defaultKnownHosts: SshKnownHosts | undefined;

/** Orvlet's store under the data root plus the read-only system and user files. */
export async function getDefaultSshKnownHosts(): Promise<SshKnownHosts> {
  if (!defaultKnownHosts) {
    const { getOrvletDataRootDir } = await import("@orvlet/services/node");
    defaultKnownHosts = new SshKnownHosts({ orvletStorePath: join(getOrvletDataRootDir(), "ssh", "known_hosts") });
  }
  return defaultKnownHosts;
}

export interface SshHostKeyCheckOptions {
  /** Defaults to `getDefaultSshKnownHosts()`. Tests pass their own files. */
  knownHosts?: SshKnownHosts;
  /** The user's answers to unknown-host prompts (one-shot). */
  confirmedHostKeys?: readonly SshConfirmedHostKey[];
  /** Called when a confirmed key was stored. */
  onHostKeyStored?: (host: string, port: number) => void;
}

export interface HostKeyCheck {
  /** The refusal from the last handshake, if the host key was refused. */
  takeRefusal(): Error | null;
}

/**
 * Installs the verifier and the host key algorithm order on an ssh2 config. Must be awaited before
 * `client.connect(config)`; call it again before each reconnect so newly stored keys are read.
 */
export async function applySshHostKeyVerification(
  config: ConnectConfig,
  host: string,
  port: number,
  options: SshHostKeyCheckOptions = {},
): Promise<HostKeyCheck> {
  const knownHosts = options.knownHosts ?? (await getDefaultSshKnownHosts());
  const preferred = await knownHosts.preferredHostKeyAlgorithms(host, port);
  let refusal: Error | null = null;
  config.hostVerifier = (key: Buffer, verify: (valid: boolean) => void) => {
    knownHosts
      .verify(host, port, key, options.confirmedHostKeys ?? [])
      .then((verdict) => {
        if (verdict.status === "refused") {
          refusal = new SshHostKeyError(verdict.problem);
          verify(false);
          return;
        }
        if (verdict.stored) options.onHostKeyStored?.(host, port);
        verify(true);
      })
      .catch((error: unknown) => {
        refusal = new Error(
          `Could not check the host key of ${host}:${port}: ${error instanceof Error ? error.message : String(error)}`,
        );
        verify(false);
      });
  };
  if (preferred.length > 0) {
    // ssh2 applies the keys in order: take the known types out of the defaults, then put them first.
    config.algorithms = {
      ...config.algorithms,
      serverHostKey: { remove: preferred, prepend: preferred } as never,
    };
  } else if (config.algorithms?.serverHostKey) {
    const { serverHostKey: _drop, ...rest } = config.algorithms;
    config.algorithms = rest;
  }
  return {
    takeRefusal() {
      const value = refusal;
      refusal = null;
      return value;
    },
  };
}
