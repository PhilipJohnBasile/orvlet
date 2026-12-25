/**
 * Trust on first use for SSH host keys (specs/ssh-host-key-verification.md): when a connection is
 * refused because the host key is unknown, ask the user to confirm the fingerprint and retry with
 * that exact answer. Changed and revoked keys are never retried.
 */
import {
  formatSshKnownHostName,
  parseSshHostKeyError,
  type RemoteTarget,
  type SshConfirmedHostKey,
  type SshHostKeyProblem,
} from "@orvlet/shared";

export interface ConnectAttemptResult<T> {
  success: boolean;
  error?: string;
  value?: T;
}

/** At most one prompt per hop (up to eight jump hosts plus the target). */
const MAX_HOST_KEY_PROMPTS = 9;

export function describeUnknownHostKeyPrompt(problem: SshHostKeyProblem): { title: string; description: string } {
  const name = formatSshKnownHostName(problem.host, problem.port);
  return {
    title: `Trust ${name}?`,
    description: [
      `Orvlet has not connected to ${name} before, and the host is not in your known_hosts files.`,
      `${problem.keyType} key fingerprint:`,
      problem.fingerprint,
      "Compare it with the fingerprint your server administrator gave you (ssh-keygen -lf on the server's host key). Trust it only if they match; Orvlet will then remember this key and refuse the connection if it ever changes.",
    ].join("\n\n"),
  };
}

/**
 * Runs `attempt` with the confirmations collected so far; each unknown-host refusal asks the user
 * and, if confirmed, retries with that exact fingerprint added.
 */
export async function retryWithHostKeyConfirmation<T>(
  attempt: (confirmed: SshConfirmedHostKey[]) => Promise<ConnectAttemptResult<T>>,
  confirm: (problem: SshHostKeyProblem) => Promise<boolean>,
  initial: SshConfirmedHostKey[] = [],
): Promise<ConnectAttemptResult<T>> {
  let confirmed = [...initial];
  for (let prompts = 0; ; prompts += 1) {
    const result = await attempt(confirmed);
    if (result.success) return result;
    const refusal = parseSshHostKeyError(result.error ?? "");
    if (!refusal || refusal.problem.kind !== "unknown" || prompts >= MAX_HOST_KEY_PROMPTS) return result;
    const { problem } = refusal;
    if (!(await confirm(problem))) {
      return {
        success: false,
        error: `Connection cancelled: the host key of ${formatSshKnownHostName(problem.host, problem.port)} (${problem.fingerprint}) was not trusted.`,
      };
    }
    confirmed = [...confirmed, { host: problem.host, port: problem.port, fingerprint: problem.fingerprint }];
  }
}

/**
 * Connects `target`, asking about unknown host keys of its SSH hops: an SSH target, or the SSH
 * execution host of a Dev Container target (its nested `sshTarget`). Other targets connect as is.
 */
export async function connectWithHostKeyConfirmation<T>(
  target: RemoteTarget,
  connect: (target: RemoteTarget) => Promise<ConnectAttemptResult<T>>,
  confirm: (problem: SshHostKeyProblem) => Promise<boolean>,
): Promise<ConnectAttemptResult<T>> {
  if (target.kind === "ssh") {
    return retryWithHostKeyConfirmation(
      (confirmed) =>
        connect(confirmed.length > 0 ? { ...target, confirmedHostKeys: confirmed } : target),
      confirm,
      target.confirmedHostKeys ?? [],
    );
  }
  if (target.kind === "devcontainer" && target.sshTarget) {
    const sshTarget = target.sshTarget;
    return retryWithHostKeyConfirmation(
      (confirmed) =>
        connect(
          confirmed.length > 0
            ? { ...target, sshTarget: { ...sshTarget, confirmedHostKeys: confirmed } }
            : target,
        ),
      confirm,
      sshTarget.confirmedHostKeys ?? [],
    );
  }
  return connect(target);
}
