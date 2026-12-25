import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { posix } from "node:path";
import { Emitter, type IDisposable } from "@orvlet/rpc";
import { quotePosixPathArg } from "@orvlet/server/remote/posixShell.js";
import type {
  IRemoteBackend,
  RemoteDisconnectEvent,
  RemoteEnvironment,
  RemoteUploadOptions,
  StdioStream,
} from "@orvlet/server/remote/backend.js";
import {
  buildDevContainerExecCommand,
  buildDevContainerUpCommand,
  createAbortError,
  DEV_CONTAINER_VERSION_PROBE,
  devContainerCliCompatibilityProblem,
  parseDevContainerUpResult,
  resolveDevContainerConfig,
  runHostCommand,
  type DevContainerUpResult,
  type ResolvedDevContainerConfig,
} from "./devcontainer-cli.js";
import {
  resolveDevContainerProfile,
  type DevContainerBackendOptions,
} from "./devcontainer-profile.js";

export { buildDevContainerExecCommand, buildDevContainerUpCommand, resolveDevContainerConfig };
export type { DevContainerBackendOptions } from "./devcontainer-profile.js";

interface StartOptions extends DevContainerBackendOptions {
  host: IRemoteBackend;
}

export class DevContainerBackend implements IRemoteBackend {
  private disposed = false;
  private readonly disconnectEmitter = new Emitter<RemoteDisconnectEvent>();
  private readonly disconnectSubscription: IDisposable | undefined;
  readonly onDidDisconnect = this.disconnectEmitter.event;

  private constructor(
    private readonly host: IRemoteBackend,
    private readonly config: ResolvedDevContainerConfig,
    private readonly startResult: DevContainerUpResult,
    private readonly profileIdentity: string,
  ) {
    this.disconnectSubscription = host.onDidDisconnect?.((event) =>
      this.disconnectEmitter.fire(event),
    );
  }

  static async start(options: StartOptions): Promise<DevContainerBackend> {
    try {
      if (options.signal?.aborted) throw createAbortError();
      const config = await resolveDevContainerConfig(options.host, options.workspaceFolder, { signal: options.signal });
      try {
        await runHostCommand(
          options.host,
          "command -v devcontainer >/dev/null 2>&1",
          "Finding the official Dev Container CLI",
          { signal: options.signal },
        );
      } catch (error) {
        if (options.signal?.aborted) throw createAbortError();
        if (error instanceof Error && error.message.includes("exit code 127")) {
          throw new Error(
            "The official Dev Container CLI is unavailable on the selected host. Install it on that host and try again.",
          );
        }
        throw error;
      }
      const { stdout: versions } = await runHostCommand(
        options.host,
        DEV_CONTAINER_VERSION_PROBE,
        "Checking the Dev Container CLI version",
        { signal: options.signal },
      );
      const incompatibility = devContainerCliCompatibilityProblem(versions);
      if (incompatibility) throw new Error(incompatibility);
      const { identity: profileIdentity, profilePath } = await resolveDevContainerProfile(
        options.host,
        config,
        options,
      );
      const { stdout } = await runHostCommand(
        options.host,
        buildDevContainerUpCommand({
          workspaceFolder: config.workspaceFolder,
          configPath: config.configPath,
          profilePath,
          profileIdentity,
        }),
        "Starting the Dev Container",
        { signal: options.signal },
      );
      return new DevContainerBackend(
        options.host,
        config,
        parseDevContainerUpResult(stdout),
        profileIdentity,
      );
    } catch (error) {
      options.host.dispose();
      if (options.signal?.aborted && (!(error instanceof Error) || error.name !== "AbortError")) {
        throw createAbortError();
      }
      throw error;
    }
  }

  get workspaceFolder(): string {
    return this.startResult.remoteWorkspaceFolder;
  }

  get containerId(): string {
    return this.startResult.containerId;
  }

  get profileKey(): string {
    return this.profileIdentity;
  }

  private execCommand(command: string): string {
    return buildDevContainerExecCommand({
      ...this.config,
      profileIdentity: this.profileIdentity,
      command,
    });
  }

  async detect(): Promise<RemoteEnvironment> {
    this.assertNotDisposed();
    const { stdout } = await runHostCommand(
      this.host,
      this.execCommand("uname -s; uname -m"),
      "Detecting the Dev Container runtime",
    );
    const [kernel, architecture] = stdout.trim().split(/\s+/u);
    const platform = kernel?.toLowerCase();
    const arch = architecture?.toLowerCase();
    const platformName = platform === "linux" ? "linux" : platform === "darwin" ? "darwin" : null;
    const archName =
      arch === "x86_64" || arch === "amd64"
        ? "x64"
        : arch === "aarch64" || arch === "arm64"
          ? "arm64"
          : null;
    if (!platformName || !archName) {
      throw new Error("The Dev Container reports an unsupported operating system or architecture");
    }
    return { platform: platformName, arch: archName };
  }

  async upload(
    localPath: string,
    remotePath: string,
    options?: RemoteUploadOptions,
  ): Promise<void> {
    this.assertNotDisposed();
    const totalBytes = await stat(localPath).then((result) => result.size);
    if (options?.signal?.aborted) {
      const error = new Error("Remote upload canceled");
      error.name = "AbortError";
      throw error;
    }
    const command = [
      `mkdir -p ${quotePosixPathArg(posix.dirname(remotePath))}`,
      `cat > ${quotePosixPathArg(remotePath)}`,
    ].join(" && ");
    const stream = await this.exec(command);
    // Read (and drop) the CLI's output: unread output stops the host transport's flow control,
    // which can stall the upload, and an SSH channel whose stdout is never read cannot report
    // that it closed.
    stream.stdout.resume();
    stream.stderr.resume();
    await new Promise<void>((resolve, reject) => {
      const readStream = createReadStream(localPath);
      const stdin = stream.stdin;
      let uploadedBytes = 0;
      let settled = false;
      const removeAbortListener = () => options?.signal?.removeEventListener("abort", onAbort);
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        removeAbortListener();
        readStream.destroy();
        const destroyableStdin = stdin as NodeJS.WritableStream & {
          destroy?: (reason?: Error) => void;
        };
        if (destroyableStdin.destroy) {
          destroyableStdin.destroy(error);
        } else {
          stdin.end();
        }
        reject(error);
      };
      const onAbort = () => {
        const error = new Error("Remote upload canceled");
        error.name = "AbortError";
        fail(error);
      };
      if (options?.signal?.aborted) {
        onAbort();
        return;
      }
      options?.signal?.addEventListener("abort", onAbort, { once: true });
      readStream.on("error", fail);
      stdin.on("error", fail);
      readStream.on("data", (chunk: Buffer) => {
        uploadedBytes += chunk.length;
        options?.onProgress?.({ uploadedBytes, totalBytes });
      });
      stream.onClose((code) => {
        if (settled) return;
        settled = true;
        removeAbortListener();
        if (code !== 0) {
          reject(new Error(`Dev Container upload failed with exit code ${code}`));
          return;
        }
        options?.onProgress?.({ uploadedBytes: totalBytes, totalBytes });
        resolve();
      });
      readStream.pipe(stdin);
    });
  }

  exec(command: string): Promise<StdioStream> {
    this.assertNotDisposed();
    return this.host.exec(this.execCommand(command));
  }

  async exists(remotePath: string): Promise<boolean> {
    this.assertNotDisposed();
    const command = `test -f ${quotePosixPathArg(remotePath)} && printf OK`;
    try {
      return (
        (
          await runHostCommand(
            this.host,
            this.execCommand(command),
            "Checking a file in the Dev Container",
          )
        ).stdout.trim() === "OK"
      );
    } catch {
      return false;
    }
  }

  async readFile(remotePath: string): Promise<string> {
    this.assertNotDisposed();
    const command = `cat ${quotePosixPathArg(remotePath)}`;
    return (
      await runHostCommand(
        this.host,
        this.execCommand(command),
        "Reading a file in the Dev Container",
      )
    ).stdout;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.disconnectSubscription?.dispose();
    this.host.dispose();
    this.disconnectEmitter.dispose();
  }

  async disposeAndWait(options?: {
    graceTimeoutMs?: number;
    killWaitTimeoutMs?: number;
  }): Promise<void> {
    this.disposed = true;
    this.disconnectSubscription?.dispose();
    this.disconnectEmitter.dispose();
    if (this.host.disposeAndWait) {
      await this.host.disposeAndWait(options);
      return;
    }
    this.host.dispose();
  }

  private assertNotDisposed(): void {
    if (this.disposed) {
      throw new Error("The Dev Container connection is closed");
    }
  }
}
