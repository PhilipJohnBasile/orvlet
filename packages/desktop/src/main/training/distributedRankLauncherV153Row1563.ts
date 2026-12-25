import { startTrainingProcess, trainingChildEnvironment } from "./trainingProcess.js";
import type { RankLauncher, RankSpec } from "./distributedTrainingV153Row1563.js";

const DEFAULT_MAX_LINE_BYTES = 64 * 1024 * 1024;

export interface LocalRankLauncherOptions {
  readonly python: string;
  readonly workerScript: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Extra environment per rank/epoch (used by acceptance fault injection only). */
  readonly extraEnv?: (rank: RankSpec, epoch: number) => Record<string, string>;
  readonly logFile?: string;
  /** Remote python and script paths for `ssh` ranks. */
  readonly remote?: { readonly python: string; readonly workerScript: string };
  /** The ssh client (default `/usr/bin/ssh`); tests substitute a stub that runs the remote command locally. */
  readonly sshExecutable?: string;
  /** Connection options for `ssh` ranks (port, identity file, known-hosts handling). */
  readonly ssh?: SshRankOptions;
  /** Longest rank stdout line (a base64 gradient or parameter vector); default 64 MiB. */
  readonly maxLineBytes?: number;
}

/** One POSIX-shell word: ssh sends the remote command as a string for the remote login shell to parse. */
export const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** Connection options an `ssh` rank may declare beyond the host (loopback test sshd, row 1563). */
export interface SshRankOptions {
  readonly port?: number;
  readonly identityFile?: string;
  /** Offer only the identity file (and no agent keys) when set. */
  readonly identitiesOnly?: boolean;
  readonly userKnownHostsFile?: string;
  readonly strictHostKeyChecking?: "yes" | "no" | "accept-new";
}

/**
 * The ssh argument vector for one rank. `--` precedes the destination, so a host can never be read as an option;
 * after the destination ssh treats every word as the remote command.
 */
export function sshRankArguments(host: string, remote: { python: string; workerScript: string }, ssh: SshRankOptions = {}): string[] {
  const args = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5"];
  if (ssh.port !== undefined) {
    if (!Number.isInteger(ssh.port) || ssh.port < 1 || ssh.port > 65535) throw new Error(`ssh rank port ${ssh.port} is not a TCP port`);
    args.push("-p", String(ssh.port));
  }
  if (ssh.identityFile !== undefined) args.push("-i", ssh.identityFile);
  if (ssh.identitiesOnly) args.push("-o", "IdentitiesOnly=yes");
  if (ssh.userKnownHostsFile !== undefined) args.push("-o", `UserKnownHostsFile=${ssh.userKnownHostsFile}`);
  if (ssh.strictHostKeyChecking !== undefined) args.push("-o", `StrictHostKeyChecking=${ssh.strictHostKeyChecking}`);
  args.push("--", host, `${shellQuote(remote.python)} ${shellQuote(remote.workerScript)}`);
  return args;
}

/** Launches ranks over stdio: a local interpreter, or ssh to a declared host. */
export function createRankLauncher(options: LocalRankLauncherOptions): RankLauncher {
  return (rank, epoch, onLine) => {
    const extra = options.extraEnv?.(rank, epoch) ?? {};
    if (rank.route === "ssh") {
      if (!rank.host) throw new Error("ssh rank has no host");
      const remote = options.remote ?? { python: "python3", workerScript: options.workerScript };
      const authSocket = (options.env ?? process.env).SSH_AUTH_SOCK;
      return startTrainingProcess({
        command: options.sshExecutable ?? "/usr/bin/ssh",
        args: sshRankArguments(rank.host, remote, options.ssh),
        // The agent socket lets the user's own ssh agent authenticate to the host the user declared.
        env: trainingChildEnvironment(options.env ?? process.env, authSocket ? { SSH_AUTH_SOCK: authSocket } : {}),
        ...(options.logFile ? { logFile: options.logFile } : {}),
        onLine,
        maxLineBytes: options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
      });
    }
    return startTrainingProcess({
      command: options.python,
      args: [options.workerScript],
      env: trainingChildEnvironment(options.env ?? process.env, extra),
      ...(options.logFile ? { logFile: options.logFile } : {}),
      onLine,
      maxLineBytes: options.maxLineBytes ?? DEFAULT_MAX_LINE_BYTES,
    });
  };
}
