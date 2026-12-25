/* eslint-disable max-lines -- the SSH backend maintains connection, exec, SFTP upload, and fallback progress linking; keeping it centralized avoids scattering the remote connection logic. */
import type { Client as SSHClient } from "ssh2";
import { createSshClient } from "./sshClientFactory.js";
import type { ConnectConfig } from "ssh2";
import { createReadStream } from "node:fs";
import { posix } from "node:path";
import { Emitter } from "@orvlet/rpc";
import { resolveOrvletRuntimeEnv } from "@orvlet/shared";
import type {
  IRemoteBackend,
  RemoteDisconnectEvent,
  RemoteDisconnectReason,
  RemoteEnvironment,
  RemoteUploadOptions,
  StdioStream,
} from "@orvlet/server/remote/backend.js";
import {
  normalizeRemoteArch,
  normalizeRemotePlatform,
  resolveRemotePlatform,
} from "@orvlet/server/remote/detectEnv.js";
import {
  createCloseEventController,
  resolveRemoteExitCode,
  UNKNOWN_REMOTE_EXIT_CODE,
} from "@orvlet/server/remote/closeEvent.js";
import {
  buildPosixShellExecCommand,
  quotePosixShellArg,
  resolvePosixHomePath,
} from "@orvlet/server/remote/posixShell.js";
import {
  buildSSHConnectConfig,
  createKeyboardInteractiveResponder,
  normalizeSSHConnectError,
} from "@orvlet/server/remote/sshAuth.js";
import {
  applySshHostKeyVerification,
  type SshHostKeyCheckOptions,
} from "@orvlet/server/remote/sshHostKeyVerification.js";
import {
  openSshJumpRoute,
  type SshEndpoint,
  type SshJumpRoute,
} from "@orvlet/server/remote/sshConnection.js";
import {
  createSSHUploadProgressReporter,
  formatSSHUploadError,
  formatSSHUploadLabel,
  readLocalFileSize,
} from "@orvlet/server/remote/sshUploadProgress.js";

export interface SSHBackendOptions {
  host: string;
  port?: number;
  username: string;
  privateKeyPath?: string;
  privateKey?: string | Buffer;
  privateKeyPassphrase?: string;
  password?: string;
  agent?: string;
  /** Jump hosts in order (ProxyJump); each hop's host key is verified. */
  jumpHosts?: SshEndpoint[];
  /** Host key verification settings (specs/ssh-host-key-verification.md). */
  hostKeys?: SshHostKeyCheckOptions;
}

type SSHUploadFailureKind = "sftp-session" | "sftp-write" | "local-read" | "aborted";

type SSHUploadFailure = Error & {
  uploadFailureKind?: SSHUploadFailureKind;
};

function normalizeUnknownError(error: unknown, fallbackMessage: string): Error {
  if (error instanceof Error) {
    return error;
  }

  if (typeof error === "string" && error.length > 0) {
    return new Error(error);
  }

  return new Error(fallbackMessage);
}

function markSSHUploadFailure(
  error: unknown,
  kind: SSHUploadFailureKind,
  fallbackMessage: string,
): SSHUploadFailure {
  const normalizedError = normalizeUnknownError(error, fallbackMessage) as SSHUploadFailure;
  normalizedError.uploadFailureKind = kind;
  return normalizedError;
}

function shouldLogSSHDebugMessage(message: string): boolean {
  return !/\bCHANNEL_(?:DATA|EXTENDED_DATA|WINDOW_ADJUST)\b/u.test(message);
}

function createUploadAbortError(): Error {
  const error = new Error("Remote upload canceled");
  error.name = "AbortError";
  return error;
}

function throwIfUploadAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw createUploadAbortError();
}

/** What OpenSSH's own client reports when the connection is lost before the command's exit status. */
export const SSH_CONNECTION_LOST_EXIT_CODE = UNKNOWN_REMOTE_EXIT_CODE;

/** A command killed by a signal reports 128 + the signal number, like a POSIX shell. */
export function sshExitCodeForSignal(signal: unknown): number {
  return resolveRemoteExitCode(null, typeof signal === "string" ? signal : undefined);
}

export class SSHBackend implements IRemoteBackend {
  private client: SSHClient;
  private connected = false;
  private readonly config: ConnectConfig;
  private readonly host: string;
  private readonly port: number;
  private readonly jumpHosts: SshEndpoint[];
  private readonly hostKeys: SshHostKeyCheckOptions;
  private jumpRoute: SshJumpRoute | null = null;
  private connecting: Promise<void> | null = null;
  private homeDirPromise: Promise<string> | null = null;
  private execUploadOnly = false;
  private disposed = false;
  private hasEverConnected = false;
  private disconnectReported = false;
  private readonly disconnectEmitter = new Emitter<RemoteDisconnectEvent>();
  readonly onDidDisconnect = this.disconnectEmitter.event;
  /**
   * Close callbacks of exec channels that have not reported an exit yet. When the connection is
   * lost, ssh2 emits a channel's "close" only after its stdout has been read to the end, so a
   * consumer that never reads stdout (an upload, a lock holder) would wait forever; these channels
   * are failed explicitly instead.
   */
  private readonly openExecChannels = new Set<(code: number) => void>();

  private failOpenExecChannels(): void {
    const pending = [...this.openExecChannels];
    this.openExecChannels.clear();
    for (const fail of pending) fail(SSH_CONNECTION_LOST_EXIT_CODE);
  }

  private readonly onClientError = (error: unknown): void => {
    if (this.disposed) {
      // When ssh2 destroys the socket after a ready timeout, the close/end stage may re-emit the error.
      // During disposal, this listener only absorbs such delayed events; it no longer re-reports them to the upper layer or triggers uncaught exceptions.
      return;
    }
    if (!this.connected && error instanceof Error && error.message === "Host denied (verification failed)") {
      // A refused host key: the pending connect rejects with the explanation (specs/ssh-host-key-verification.md).
      this.reportDisconnect("error", error);
      return;
    }
    const normalizedError = normalizeSSHConnectError(error);
    // If the underlying connection drops after ready, ssh2 keeps emitting "error" events.
    // Without a regular listener, Node treats it as an uncaught exception and throws it directly, which may crash the host process.
    // Record the error details here before rethrowing; if the upper layer receives the failure and exits the host, the real error details will be lost.
    console.error("[ssh] client error:", normalizedError);
    this.reportDisconnect("error", normalizedError);
  };

  private readonly onClientClose = (): void => {
    this.reportDisconnect("close");
  };

  private readonly onClientEnd = (): void => {
    this.reportDisconnect("end");
  };

  constructor(options: SSHBackendOptions) {
    this.client = createSshClient();
    this.client.on("error", this.onClientError);
    this.client.on("close", this.onClientClose);
    this.client.on("end", this.onClientEnd);
    this.host = options.host;
    this.port = options.port ?? 22;
    this.jumpHosts = options.jumpHosts ?? [];
    this.hostKeys = options.hostKeys ?? {};
    this.config = buildSSHConnectConfig({
      host: options.host,
      port: options.port,
      username: options.username,
      privateKey: options.privateKey,
      passphrase: options.privateKeyPassphrase,
      password: options.password,
      agent: options.agent,
    });
    if (resolveOrvletRuntimeEnv(process.env) === "development") {
      this.config.debug = (message: string) => {
        // The SSH ready excerpt only contains client-timeout, so it cannot tell whether TCP, negotiation, or authentication is stuck.
        // Only output ssh2 handshake details in the development environment; CHANNEL_DATA / EXTENDED_DATA are the command's stdout/stderr data packets,
        // During downloads, chunks are captured at high frequency; filter them out so the connection window and electron logs are not drowned by low-level transfer events.
        if (!shouldLogSSHDebugMessage(message)) {
          return;
        }
        console.debug(`[ssh2] ${message}`);
      };
    }
    if (typeof options.password === "string" && options.password.length > 0) {
      // `ssh2` Type definition is missed keyboard-interactive The incident, but actually supported when operating.
      // Locally converted EventEmitter Interface, avoid down the whole section of the code for one event any.
      (
        this.client as unknown as {
          on(event: string, listener: (...args: unknown[]) => void): void;
        }
      ).on(
        "keyboard-interactive",
        createKeyboardInteractiveResponder(options.password) as unknown as (
          ...args: unknown[]
        ) => void,
      );
    }
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error("SSH backend Released and unable to re-connect");
    }
  }

  private async ensureConnected(): Promise<void> {
    // Connection cancellation will be released first backend, But late deploy/cleanup continuation still possible
    // Called ensureConnected. ssh2 Client supported end Then again connect, must be in backend The boundaries prevent the old evidence from reviving.
    this.assertNotDisposed();
    if (this.connected) return;
    // Concurrent callers share one handshake instead of calling connect twice on the same client.
    this.connecting ??= this.connectOnce().finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  private async connectOnce(): Promise<void> {
    // Each (re)connect reads the known hosts again and verifies the key before authentication.
    const config: ConnectConfig = { ...this.config };
    const hostKeyCheck = await applySshHostKeyVerification(config, this.host, this.port, this.hostKeys);
    this.jumpRoute?.close();
    this.jumpRoute = null;
    if (this.jumpHosts.length > 0) {
      this.jumpRoute = await openSshJumpRoute(this.jumpHosts, { host: this.host, port: this.port }, this.hostKeys);
      console.log(`[ssh] connecting to ${this.host}:${this.port} through ${this.jumpRoute.hops.join(" -> ")}`);
      config.sock = this.jumpRoute.sock;
    }
    this.assertNotDisposed();
    return new Promise((resolve, reject) => {
      const handleReady = () => {
        this.client.off("error", handleConnectError);
        if (this.disposed) {
          // dispose and ssh2 ready It may be mistaken; late ready If remarked connected,
          // followed detect It will continue to use the old certificate that has been cancelled socket, And the original call failed.
          this.client.end();
          reject(new Error("SSH backend Released and unable to re-connect"));
          return;
        }
        this.connected = true;
        this.hasEverConnected = true;
        this.disconnectReported = false;
        resolve();
      };
      const handleConnectError = (error: unknown) => {
        this.client.off("ready", handleReady);
        this.jumpRoute?.close();
        this.jumpRoute = null;
        reject(hostKeyCheck.takeRefusal() ?? normalizeSSHConnectError(error));
      };
      this.client.once("ready", handleReady);
      this.client.once("error", handleConnectError);
      this.client.connect(config);
    });
  }

  private reportDisconnect(reason: RemoteDisconnectReason, error?: Error): void {
    this.failOpenExecChannels();
    const shouldReport =
      !this.disposed && !this.disconnectReported && (this.connected || this.hasEverConnected);

    this.connected = false;
    this.homeDirPromise = null;

    if (!shouldReport) {
      return;
    }

    this.disconnectReported = true;
    this.disconnectEmitter.fire(error ? { reason, error } : { reason });
  }

  async detect(): Promise<RemoteEnvironment> {
    await this.ensureConnected();
    const reportedPlatform = normalizeRemotePlatform(await this.execSimple("uname -s"));
    const arch = normalizeRemoteArch(await this.execSimple("uname -m"));
    const kernelOstype = await this.readKernelOstype();
    const platform = resolveRemotePlatform(reportedPlatform, kernelOstype);

    if (platform !== reportedPlatform) {
      console.warn(
        `[ssh] detect: uname reported ${reportedPlatform}, but kernel ostype is ${kernelOstype}; fallback to ${platform}`,
      );
    }

    return { platform, arch };
  }

  async upload(
    localPath: string,
    remotePath: string,
    options?: RemoteUploadOptions,
  ): Promise<void> {
    throwIfUploadAborted(options?.signal);
    await this.ensureConnected();
    this.assertNotDisposed();
    const resolved = await this.resolveRemotePath(remotePath);
    throwIfUploadAborted(options?.signal);
    this.assertNotDisposed();
    const uploadLabel = formatSSHUploadLabel(resolved);
    console.log(`[ssh] upload: resolved ${uploadLabel} to ${resolved}`);
    const dir = posix.dirname(resolved);
    await this.execSimple(`mkdir -p ${quotePosixShellArg(dir)}`);

    if (this.execUploadOnly) {
      // exec-only Only cache transmission capacity, cannot lose the independent cancellation signals and progress rebounds every upload;
      // Otherwise for the first time SFTP The following resource after the drop will be disconnected from the connection cancellation process, and UI Stop updating progress.
      await this.uploadViaExec(localPath, resolved, options);
      return;
    }

    try {
      await this.uploadViaSftp(localPath, resolved, options);
    } catch (error) {
      if (!this.shouldFallbackToExecUpload(error)) {
        throw error;
      }

      // Some network environments/bastion hosts route exec and SFTP to different filesystem views.
      // If SFTP fails with NO_SUCH_FILE on a path verified writable via shell, fall back to `cat > file`
      // over the shell channel to avoid treating gateway SFTP limitations as connection failures.
      // Persist exec-only state for this backend instance to avoid repeated SFTP failures.
      this.execUploadOnly = true;
      console.warn(
        `[ssh] upload: switching ${uploadLabel} from sftp to exec pipe after ${this.describeUploadFailure(error)}`,
      );
      await this.uploadViaExec(localPath, resolved, options);
    }
  }

  async exec(command: string): Promise<StdioStream> {
    await this.ensureConnected();
    // ensureConnected of await with real creation channel Between allowing the removal of the barrier insert, it must be re-analysed.
    this.assertNotDisposed();
    return new Promise((resolve, reject) => {
      // SSH exec It will be delivered first to remote users shell; fish It will be placed in the script `download=` Wait POSIX Language is a mistake.
      // in SSH Unity of the border /bin/sh, guaranteed remote deploy, preflight and server Start script is declared according to the project POSIX shell Language of Execution.
      this.client.exec(buildPosixShellExecCommand(command), (err, channel) => {
        if (err) return reject(err);

        const onClose = createCloseEventController();
        let fired = false;
        const fireOnce = (code: number) => {
          if (fired) return;
          fired = true;
          this.openExecChannels.delete(fireOnce);
          // remote deploy Execute a lot of short commands and successfully withdraw code=0 The logs do not check value and will be scratched.
          // Here only the failure removal code is retained, and the normal process is expressed by the upper level of stage logs and progress logs.
          if (code !== 0) {
            console.warn(`[ssh] exec channel failed: code=${code}`);
          }
          onClose.fire(code);
        };

        // ssh2 channels may fire 'exit' before 'close', or sometimes only one of them.
        // An exit-signal carries code=null and a close without exit-status carries no code;
        // neither represents success.
        channel.on("exit", (code: number | null, signal?: string) => {
          fireOnce(resolveRemoteExitCode(code, signal));
        });
        channel.on("close", (code?: number | null, signal?: string) => {
          fireOnce(resolveRemoteExitCode(code, signal));
        });
        this.openExecChannels.add(fireOnce);

        resolve({
          stdin: channel.stdin,
          stdout: channel,
          stderr: channel.stderr,
          onClose: onClose.event,
        });
      });
    });
  }

  async exists(remotePath: string): Promise<boolean> {
    try {
      const resolvedRemotePath = await this.resolveRemotePath(remotePath);
      const result = await this.execSimple(
        `test -f ${quotePosixShellArg(resolvedRemotePath)} && printf OK`,
      );
      return result.trim() === "OK";
    } catch {
      return false;
    }
  }

  async readFile(remotePath: string): Promise<string> {
    const resolvedRemotePath = await this.resolveRemotePath(remotePath);
    return this.execSimple(`cat ${quotePosixShellArg(resolvedRemotePath)}`);
  }

  /** Execute a simple command and return stdout as string */
  private async execSimple(command: string): Promise<string> {
    // Probes (exists/readFile) can be a composite backend's first call, before detect/deploy:
    // connect here so they never fail with a bare "Not connected".
    await this.ensureConnected();
    this.assertNotDisposed();
    return new Promise((resolve, reject) => {
      // execSimple It will also be implemented POSIX Parts (for example `[ -r ... ]`, The variable is open).
      // here and exec Keep the same level shell Strategy and avoidance detect/exists/readFile in fish default shell First of all, the implementation fails.
      this.client.exec(buildPosixShellExecCommand(command), (err, channel) => {
        if (err) return reject(err);
        let stdout = "";
        let stderr = "";
        let done = false;
        let exitCode: number | null = null;

        channel.on("data", (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        channel.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString();
        });

        const finish = (code: number) => {
          if (done) return;
          done = true;
          if (code !== 0) {
            reject(new Error(`Command failed (code ${code}): ${stderr || stdout}`));
          } else {
            resolve(stdout);
          }
        };

        // ssh2 In the short command scenario, it may start exit, Again a disguise stdout data.
        // cannot be exit The incident directly finish: They will follow data Losing, leading to platform/arch random recognition is empty.
        // Change only here close Finish and prioritize use exit Record real output code, avoiding mistake judgment success.
        channel.on("exit", (code: number | null, signal?: string) => {
          exitCode = resolveRemoteExitCode(code, signal);
        });
        channel.on("close", (code?: number | null, signal?: string) => {
          finish(exitCode ?? resolveRemoteExitCode(code, signal));
        });
      });
    });
  }

  private async resolveHomeDir(): Promise<string> {
    if (this.homeDirPromise) {
      return this.homeDirPromise;
    }

    const pending = this.execSimple('printf %s "$HOME"').then((homeDir) => homeDir.trim());
    this.homeDirPromise = pending;
    // A failed probe must not poison later retries with a cached rejection.
    pending.catch(() => {
      if (this.homeDirPromise === pending) this.homeDirPromise = null;
    });
    return pending;
  }

  private async readKernelOstype(): Promise<string> {
    try {
      return (
        await this.execSimple(
          "if [ -r /proc/sys/kernel/ostype ]; then cat /proc/sys/kernel/ostype; fi",
        )
      ).trim();
    } catch {
      return "";
    }
  }

  private shouldFallbackToExecUpload(error: unknown): boolean {
    const uploadFailureKind = (error as SSHUploadFailure | undefined)?.uploadFailureKind;
    return uploadFailureKind === "sftp-session" || uploadFailureKind === "sftp-write";
  }

  private describeUploadFailure(error: unknown): string {
    const uploadFailureKind = (error as SSHUploadFailure | undefined)?.uploadFailureKind;
    const errorLabel = formatSSHUploadError(error);
    return uploadFailureKind ? `${uploadFailureKind} failure (${errorLabel})` : errorLabel;
  }

  private async uploadViaSftp(
    localPath: string,
    resolvedRemotePath: string,
    options?: RemoteUploadOptions,
  ): Promise<void> {
    throwIfUploadAborted(options?.signal);
    this.assertNotDisposed();
    const uploadLabel = formatSSHUploadLabel(resolvedRemotePath);
    const totalBytes = await readLocalFileSize(localPath);
    const progressReporter = createSSHUploadProgressReporter("sftp", uploadLabel, totalBytes);
    const reportProgress = (uploadedBytes: number, force: boolean) => {
      progressReporter(uploadedBytes, force);
      options?.onProgress?.({ uploadedBytes, totalBytes: totalBytes ?? 0 });
    };

    return new Promise((resolve, reject) => {
      this.client.sftp((err, sftp) => {
        if (err) {
          // session/write Failure will be upload() United down and record once warn; Let me remember here first error,
          // The same recovery event will occur simultaneously error + warn, Misconduct is a failure of implementation.
          reject(markSSHUploadFailure(err, "sftp-session", "Failed to open SFTP session"));
          return;
        }
        console.log(
          `[ssh] upload: started via sftp for ${uploadLabel} (${localPath} -> ${resolvedRemotePath})`,
        );

        const readStream = createReadStream(localPath);
        const writeStream = sftp.createWriteStream(resolvedRemotePath);
        let transferredBytes = 0;
        let settled = false;
        let suppressFollowupStreamErrors = false;

        const resolveOnce = () => {
          if (settled) {
            return;
          }
          settled = true;
          options?.signal?.removeEventListener("abort", abortOnce);
          reportProgress(transferredBytes, true);
          console.log(`[ssh] upload: completed via sftp for ${uploadLabel}`);
          sftp.end();
          resolve();
        };

        const rejectOnce = (error: unknown, kind: SSHUploadFailureKind, message: string) => {
          if (settled) {
            return;
          }
          settled = true;
          options?.signal?.removeEventListener("abort", abortOnce);
          suppressFollowupStreamErrors = true;
          // SFTP If it fails to stop immediately read stream, He will continue to read the documents 100%,
          // UI It will be cut exec pipe And then there was a false set `[sftp] upload progress`.
          // At the moment of failure, the two ends are stopped stream, Ensure that the progress log of the first mode of upload stops immediately.
          // Be careful not to put the original error Eat again destroy, Otherwise, the cleaning path itself will be repeated error The Diary.
          readStream.unpipe(writeStream);
          readStream.destroy();
          const destroyableWriteStream = writeStream as NodeJS.WritableStream & {
            destroy?: (error?: Error) => void;
          };
          if (typeof destroyableWriteStream.destroy === "function") {
            destroyableWriteStream.destroy();
          }
          sftp.end();
          reject(markSSHUploadFailure(error, kind, message));
        };

        const abortOnce = () => {
          rejectOnce(createUploadAbortError(), "aborted", "Remote upload canceled");
        };
        if (options?.signal?.aborted) {
          abortOnce();
          return;
        }
        options?.signal?.addEventListener("abort", abortOnce, { once: true });

        readStream.on("data", (chunk: Buffer) => {
          if (settled) {
            return;
          }
          transferredBytes += chunk.length;
          reportProgress(transferredBytes, false);
        });
        writeStream.on("close", resolveOnce);
        writeStream.on("error", (error: Error) => {
          if (settled || suppressFollowupStreamErrors) {
            return;
          }
          rejectOnce(error, "sftp-write", `Failed to write ${resolvedRemotePath} over SFTP`);
        });
        readStream.on("error", (error: Error) => {
          if (settled || suppressFollowupStreamErrors) {
            return;
          }
          console.error(
            `[ssh] upload: local read failed for ${uploadLabel}: ${formatSSHUploadError(error)}`,
          );
          rejectOnce(error, "local-read", `Failed to read local file ${localPath}`);
        });
        readStream.pipe(writeStream);
      });
    });
  }

  private async uploadViaExec(
    localPath: string,
    resolvedRemotePath: string,
    options?: RemoteUploadOptions,
  ): Promise<void> {
    const uploadLabel = formatSSHUploadLabel(resolvedRemotePath);
    const totalBytes = await readLocalFileSize(localPath);
    const progressReporter = createSSHUploadProgressReporter("exec", uploadLabel, totalBytes);
    const reportProgress = (uploadedBytes: number, force: boolean) => {
      progressReporter(uploadedBytes, force);
      options?.onProgress?.({ uploadedBytes, totalBytes: totalBytes ?? 0 });
    };
    throwIfUploadAborted(options?.signal);
    const parentDir = posix.dirname(resolvedRemotePath);
    const command = `mkdir -p ${quotePosixShellArg(parentDir)} && cat > ${quotePosixShellArg(resolvedRemotePath)}`;
    console.log(
      `[ssh] upload: started via exec pipe for ${uploadLabel} (${localPath} -> ${resolvedRemotePath})`,
    );
    const stream = await this.exec(command);

    await new Promise<void>((resolve, reject) => {
      const readStream = createReadStream(localPath);
      const stdin = stream.stdin;
      let transferredBytes = 0;
      let settled = false;

      const finishWithError = (error: Error) => {
        if (settled) {
          return;
        }
        settled = true;
        options?.signal?.removeEventListener("abort", abortOnce);
        readStream.destroy();
        const destroyableStdin = stdin as NodeJS.WritableStream & {
          destroy?: (reason?: Error) => void;
        };
        if (typeof destroyableStdin.destroy === "function") {
          destroyableStdin.destroy(error);
        } else {
          stdin.end();
        }
        reject(error);
      };

      const abortOnce = () => finishWithError(createUploadAbortError());
      if (options?.signal?.aborted) {
        abortOnce();
        return;
      }
      options?.signal?.addEventListener("abort", abortOnce, { once: true });

      readStream.on("error", (error) => finishWithError(error));
      readStream.on("data", (chunk: Buffer) => {
        transferredBytes += chunk.length;
        reportProgress(transferredBytes, false);
      });
      stdin.on("error", (error: Error) => finishWithError(error));
      readStream.pipe(stdin);
      stream.onClose((code) => {
        if (settled) {
          return;
        }
        settled = true;
        options?.signal?.removeEventListener("abort", abortOnce);
        reportProgress(transferredBytes, true);
        if (code !== 0) {
          console.error(`[ssh] upload: exec pipe failed for ${uploadLabel}: exit code ${code}`);
          reject(new Error(`SSH exec upload failed with exit code ${code}`));
          return;
        }
        console.log(`[ssh] upload: completed via exec pipe for ${uploadLabel}`);
        resolve();
      });
    });
  }

  private async resolveRemotePath(remotePath: string): Promise<string> {
    const homeDir = await this.resolveHomeDir();
    return resolvePosixHomePath(remotePath, homeDir);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    // After the first hand failing, ssh2 Maybe in socket end/close Continue to send error.
    // dispose after retaining onClientError as no-op sink, cannot be end/close The event is removed in advance
    // Otherwise, the event will be delayed uncaughtException, Let them share Window Host Take the band out of the other workspace.
    // client Only by current backend The hearing system will be held client Recycling together; priority here is to ensure that the retirement phase does not collapse.
    this.client.off("close", this.onClientClose);
    this.client.off("end", this.onClientEnd);
    this.failOpenExecChannels();
    this.client.end();
    this.jumpRoute?.close();
    this.jumpRoute = null;
    this.connected = false;
    this.disconnectEmitter.dispose();
  }
}
