import { SocketProtocol, ChannelClient } from "@orvlet/rpc";
import { ORVLET_APPLICATION_RUN_ID_ENV, parseApplicationRunId } from "@orvlet/shared/application-run";
import type { IServiceAccessor } from "@orvlet/services";
import { RemoteServiceAccess } from "@orvlet/client";
import {
  SERVICE_AUTHORITY_MODE_ENV,
  ORVLET_APP_VERSION_ENV,
  ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV,
  ORVLET_DYNAMIC_WORKFLOW_MODE_ENV,
  formatLogPrefix,
  ORVLET_REMOTE_HTTP_PROXY_ENV_KEY,
  ORVLET_REMOTE_NO_PROXY_ENV_KEY,
  ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY,
  sanitizeHelloAckRuntimeEnv,
  type HelloAckRuntimeEnv,
} from "@orvlet/shared";
import type { IRemoteBackend } from "./backend.js";
import { wrapStdioStream } from "./stdio-socket.js";
import { performHandshake } from "./handshake.js";
import { deployServer } from "./deploy.js";
import type { DeployOptions } from "./deploy.js";
import { assertSupportedRemoteEnvironment } from "@orvlet/server/remote/remotePlatformSupport.js";
import { quotePosixShellArg } from "./posixShell.js";
import { formatWslProxyForLog } from "./wslProxy.js";

const BACKEND_DISCONNECT_EXIT_CODE = -1;

export interface ConnectOptions extends DeployOptions {
  /** Client identifier for handshake */
  clientId?: string;
  /** Handshake timeout in ms (default: 10000) */
  handshakeTimeout?: number;
  /** Skip deploy step (assume server is already deployed) */
  skipDeploy?: boolean;
  /** The app version to pass to the remote agent; the model request header identifies the startup version */
  appVersion?: string;
  /** Non-sensitive production environment variables to inherit for the remote server/agent; the caller may pass env broadly, and the server side filters it against the whitelist. */
  remoteRuntimeEnv?: Record<string, string | undefined>;
  /** Network configuration exposed by the Desktop Host to the Agent for a desktop-attached WSL server. */
  remoteRuntimeNetwork?: RemoteRuntimeNetworkOptions;
  /**
   * Keep the remote server running when this connection ends and rejoin it on the next connection
   * (specs/ssh-remote-workspaces.md). The key names the workspace's keeper on the remote host.
   */
  keeperKey?: string;
  /** Called once the handshake says whether the connection rejoined a running keeper. */
  onKeeperInfo?: (info: KeeperConnectionInfo) => void;
  /** Remote stdio close callback (so the upper layer can detect the disconnect and trigger cleanup) */
  onDidRemoteClose?: (event: { code: number }) => void;
}

export interface RemoteRuntimeNetworkOptions {
  httpProxy?: string;
  noProxy?: string;
  /** Only the Host's permission settings are allowed to override the remote's own previous settings. */
  authoritative?: boolean;
}

export interface KeeperConnectionInfo {
  key: string;
  /** True when this connection rejoined a server that kept running since an earlier connection. */
  resumed: boolean;
  startedAt: number;
  detachedMs?: number;
}

export interface RemoteConnection {
  /** Set when the remote server runs as a keeper. */
  keeper?: KeeperConnectionInfo;
  services: IServiceAccessor;
  client: ChannelClient;
  dispose(): void;
  disposeAndWait(options?: { timeoutMs?: number }): Promise<void>;
}

const REMOTE_RUNTIME_ENV_KEYS = [
  "ORVLET_ENV",
  // Calculated and downloaded by Desktop Main; the remote server only consumes it and does not recalculate.
  ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV,
  // Overridden locally by Desktop Main according to the file structure (buildHostProcessEnv),
  // so that after transmission over SSH/WSL/Docker, the remote Host and local Host end up in the same position.
  ORVLET_DYNAMIC_WORKFLOW_MODE_ENV,
] as const;

export type RemoteRuntimeEnvKey = (typeof REMOTE_RUNTIME_ENV_KEYS)[number] | typeof ORVLET_APPLICATION_RUN_ID_ENV;
export type RemoteRuntimeEnv = Partial<Record<RemoteRuntimeEnvKey, string>>;

export function pickRemoteRuntimeEnv(env: Record<string, string | undefined>): RemoteRuntimeEnv {
  const picked: RemoteRuntimeEnv = {};
  for (const key of REMOTE_RUNTIME_ENV_KEYS) {
    const value = env[key]?.trim();
    if (value) {
      picked[key] = value;
    }
  }
  const applicationRunId = parseApplicationRunId(env[ORVLET_APPLICATION_RUN_ID_ENV]);
  if (applicationRunId) picked[ORVLET_APPLICATION_RUN_ID_ENV] = applicationRunId;
  return picked;
}

function createRemoteConnectAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) {
    return signal.reason;
  }
  const error = new Error("Remote connection canceled");
  error.name = "AbortError";
  return error;
}

function throwIfRemoteConnectAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw createRemoteConnectAbortError(signal);
  }
}

/**
 * Connect to a remote orvlet server via an IRemoteBackend.
 *
 * Steps:
 * 1. detect() → { platform, arch }
 * 2. Deploy if needed (upload node + server bundle + node-pty)
 * 3. exec server command
 * 4. Handshake (read hello, send ack)
 * 5. Wrap stdio → ISocket → SocketProtocol → ChannelClient → RemoteServiceAccess
 */
export async function connectRemote(
  backend: IRemoteBackend,
  options?: ConnectOptions,
): Promise<RemoteConnection> {
  const signal = options?.signal;
  let backendDisposed = false;
  const disposeBackendOnce = () => {
    if (backendDisposed) {
      return;
    }
    backendDisposed = true;
    backend.dispose();
  };
  if (signal?.aborted) {
    disposeBackendOnce();
    throw createRemoteConnectAbortError(signal);
  }

  let removeAbortListener: () => void = () => undefined;
  try {
    const connecting = connectRemoteUnchecked(backend, options);
    if (!signal) {
      return await connecting;
    }
    const aborted = new Promise<never>((_resolve, reject) => {
      const onAbort = () => {
        // After the Window Host is merged, it is no longer possible to kill the independent SSH Host process to cancel the connection; if there is only
        // Logical waiter ended; detect/deploy/upload will keep occupying the old certificates and connections, since connectivity has not started yet.
        // External release: the exclusive backend can be safely released, and the caller can stop waiting immediately.
        disposeBackendOnce();
        reject(createRemoteConnectAbortError(signal));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      removeAbortListener = () => signal.removeEventListener("abort", onAbort);
    });
    const guardedConnecting = connecting.then((connection) => {
      if (signal.aborted) {
        connection.dispose();
        throw createRemoteConnectAbortError(signal);
      }
      return connection;
    });
    return await Promise.race([guardedConnecting, aborted]);
  } catch (error) {
    // detect/deploy/handshake The time of failure has not yet returned RemoteConnection, No calling dispose backend.
    disposeBackendOnce();
    throw error;
  } finally {
    removeAbortListener();
  }
}

async function connectRemoteUnchecked(
  backend: IRemoteBackend,
  options?: ConnectOptions,
): Promise<RemoteConnection> {
  const clientId = options?.clientId ?? `desktop-${Date.now()}`;

  const log = (...args: unknown[]) =>
    console.log(formatLogPrefix("connectRemote", process.pid), ...args);

  // 1. Detect remote environment
  log("detecting remote env...");
  const env = await backend.detect();
  throwIfRemoteConnectAborted(options?.signal);
  log("detected:", env);
  assertSupportedRemoteEnvironment(env);

  const remoteRuntimeNetwork = await resolveRemoteRuntimeNetwork(
    backend,
    options?.remoteRuntimeNetwork,
    log,
  );

  // 2. Deploy server if needed
  if (!options?.skipDeploy) {
    log("deploying server...");
    await deployServer(backend, env, options);
    throwIfRemoteConnectAborted(options?.signal);
    log("deploy complete");
  }

  // 3. Launch server
  log("launching remote server...");
  const stream = await backend.exec(buildRemoteServerCommand(options, remoteRuntimeNetwork, options?.keeperKey));
  throwIfRemoteConnectAborted(options?.signal);
  log("remote server exec started");

  // Forward stderr for debugging
  stream.stderr.on("data", (chunk: Buffer) => {
    // The Distance orvlet-server The Service Diary Goes stderr, Write directly host stderr It may be transmitted by a structured log.
    // converted here host of console The journal, to remote sqlite Initiation/The lock conflict logs can be stable appearing on the connectivity log panel and the start terminal.
    console.log(`[remote] ${chunk.toString().trimEnd()}`);
  });

  // 4. Handshake
  log("performing handshake...");
  const handshakeRuntimeEnv = buildRemoteHandshakeRuntimeEnv(options, remoteRuntimeNetwork);
  const { hello, remaining } = await performHandshake(
    stream,
    clientId,
    options?.handshakeTimeout,
    handshakeRuntimeEnv,
  );
  throwIfRemoteConnectAborted(options?.signal);
  log("handshake done, server version:", hello.version);
  const keeper = hello.keeper;
  if (keeper) {
    log(
      keeper.resumed
        ? `rejoined the remote server that kept running (detached ${Math.round((keeper.detachedMs ?? 0) / 1000)}s)`
        : "started a remote server that keeps running when this connection ends",
    );
    options?.onKeeperInfo?.(keeper);
  }

  // 5. Wrap into RPC channel
  // If there's remaining data from handshake, push it back to the stream
  // so it gets picked up by wrapStdioStream's data listener
  if (remaining && remaining.length > 0) {
    (stream.stdout as NodeJS.ReadableStream & { unshift(chunk: Buffer): void }).unshift(remaining);
  }

  const socket = wrapStdioStream(stream);
  const protocol = new SocketProtocol(socket);
  const client = new ChannelClient(protocol);
  const services = new RemoteServiceAccess(client);
  let hasReportedRemoteClose = false;
  let hasStreamClosed = false;
  let resolveStreamClosed!: () => void;
  const streamClosed = new Promise<void>((resolve) => {
    resolveStreamClosed = resolve;
  });
  const reportRemoteClose = (code: number) => {
    if (hasReportedRemoteClose) {
      return;
    }
    hasReportedRemoteClose = true;
    // Nothing can answer once the remote is gone (stdio closed or the backend reported a
    // disconnect): reject in-flight and later calls now instead of waiting for the owner to dispose.
    client.dispose();
    options?.onDidRemoteClose?.({ code });
  };

  const backendDisconnectDisposable = backend.onDidDisconnect?.((event) => {
    // SSH keepalive Half-open connection is found at the distance server stdio channel Not necessary immediately close.
    // here to take backend Closing the same link to the same link, host/main/UI Recycling is there session-close and receiving.
    const errorMessage = event.error?.message;
    log(
      errorMessage
        ? `remote backend disconnected: ${event.reason}: ${errorMessage}`
        : `remote backend disconnected: ${event.reason}`,
    );
    reportRemoteClose(BACKEND_DISCONNECT_EXIT_CODE);
  });
  const streamCloseDisposable = stream.onClose((code) => {
    hasStreamClosed = true;
    resolveStreamClosed();
    reportRemoteClose(code);
  });

  let disposalStarted = false;
  let backendDisposed = false;
  let disposeAndWaitInFlight: Promise<void> | null = null;
  const beginDisposal = () => {
    if (disposalStarted) {
      return;
    }
    disposalStarted = true;
    backendDisconnectDisposable?.dispose();
    client.dispose();
    protocol.dispose();
    // stdin.end must be in any await Synchronize trigger before, let the remote stdio server received immediately EOF.
    socket.dispose();
  };
  const disposeBackend = () => {
    if (backendDisposed) {
      return;
    }
    backendDisposed = true;
    streamCloseDisposable.dispose();
    backend.dispose();
  };
  const disposeBackendAndWait = async () => {
    if (backendDisposed) {
      return;
    }
    backendDisposed = true;
    streamCloseDisposable.dispose();
    if (backend.disposeAndWait) {
      await backend.disposeAndWait();
      return;
    }
    backend.dispose();
  };

  return {
    ...(keeper ? { keeper } : {}),
    services,
    client,
    dispose() {
      beginDisposal();
      disposeBackend();
    },
    disposeAndWait(disposeOptions) {
      if (disposeAndWaitInFlight) {
        return disposeAndWaitInFlight;
      }
      beginDisposal();
      if (backendDisposed || hasStreamClosed) {
        disposeBackend();
        return Promise.resolve();
      }

      const timeoutMs = Math.max(disposeOptions?.timeoutMs ?? 5_000, 0);
      disposeAndWaitInFlight = (async () => {
        let timeout: ReturnType<typeof setTimeout> | undefined;
        const deadline = new Promise<"timed-out">((resolve) => {
          timeout = setTimeout(() => resolve("timed-out"), timeoutMs);
        });
        const result = await Promise.race([streamClosed.then(() => "closed" as const), deadline]);
        if (timeout) {
          clearTimeout(timeout);
        }
        if (result === "timed-out") {
          log(`remote stdio close timed out after ${timeoutMs}ms`);
        }
        await disposeBackendAndWait();
      })();
      return disposeAndWaitInFlight;
    },
  };
}

async function resolveRemoteRuntimeNetwork(
  backend: IRemoteBackend,
  network: RemoteRuntimeNetworkOptions | undefined,
  log: (...args: unknown[]) => void,
): Promise<RemoteRuntimeNetworkOptions | undefined> {
  if (!network || !backend.resolveRuntimeProxy) {
    // The ability to understand the distance WSL backend to receive this authority network boundaries;
    // SSH/Docker Even if the error options Also keep the original start command.
    return undefined;
  }
  if (!network.httpProxy?.trim()) {
    return network;
  }

  try {
    const resolvedProxy = await backend.resolveRuntimeProxy(network.httpProxy);
    if (resolvedProxy !== network.httpProxy) {
      log(
        "resolved remote runtime proxy via wsl-host-gateway",
        formatWslProxyForLog(network.httpProxy),
        "->",
        formatWslProxyForLog(resolvedProxy),
      );
    }
    return { ...network, httpProxy: resolvedProxy };
  } catch (error) {
    // Generation understanding analysis is only improved when running; analysis fails when using the set-up page original value, avoiding WSL would make the local workspace impossible to connect to.
    log(
      "remote runtime proxy resolution failed; using configured endpoint",
      error instanceof Error ? error.message : String(error),
    );
    return network;
  }
}

export function buildRemoteHandshakeRuntimeEnv(
  options: ConnectOptions | undefined,
  remoteRuntimeNetwork: RemoteRuntimeNetworkOptions | undefined,
): HelloAckRuntimeEnv {
  const raw: Record<string, string | undefined> = {
    ...pickRemoteRuntimeEnv(options?.remoteRuntimeEnv ?? {}),
  };
  const appVersion = options?.appVersion?.trim();
  if (appVersion) {
    raw[ORVLET_APP_VERSION_ENV] = appVersion;
  }
  if (remoteRuntimeNetwork?.authoritative) {
    raw[ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY] = "1";
    if (remoteRuntimeNetwork.httpProxy !== undefined) {
      raw[ORVLET_REMOTE_HTTP_PROXY_ENV_KEY] = remoteRuntimeNetwork.httpProxy;
    }
    if (remoteRuntimeNetwork.noProxy !== undefined) {
      raw[ORVLET_REMOTE_NO_PROXY_ENV_KEY] = remoteRuntimeNetwork.noProxy;
    }
  }
  return sanitizeHelloAckRuntimeEnv(raw);
}

export function buildRemoteServerCommand(
  options: ConnectOptions | undefined,
  remoteRuntimeNetwork: RemoteRuntimeNetworkOptions | undefined,
  keeperKey?: string,
  keeperMode: "attach" | "stop" = "attach",
): string {
  const envParts = [
    `${SERVICE_AUTHORITY_MODE_ENV}="desktop-attached-remote"`,
    'ORVLET_SERVER_RUNTIME_ROOT="$HOME/.orvlet/server"',
  ];
  for (const [key, value] of Object.entries(
    pickRemoteRuntimeEnv(options?.remoteRuntimeEnv ?? {}),
  )) {
    envParts.push(`${key}=${quotePosixShellArg(value)}`);
  }
  const appVersion = options?.appVersion?.trim();
  if (appVersion) {
    // The Distance server is passed SSH/WSL/Docker Starts separately, don’t inherit the table host env.
    // This is evident app Version as a remote process env Injection and Distance agent Can be requested in the model header Take the version.
    envParts.push(`${ORVLET_APP_VERSION_ENV}=${quotePosixShellArg(appVersion)}`);
  }
  if (remoteRuntimeNetwork?.authoritative) {
    envParts.push(`${ORVLET_REMOTE_RUNTIME_NETWORK_AUTHORITY_ENV_KEY}='1'`);
    if (remoteRuntimeNetwork.httpProxy !== undefined) {
      envParts.push(
        `${ORVLET_REMOTE_HTTP_PROXY_ENV_KEY}=${quotePosixShellArg(remoteRuntimeNetwork.httpProxy)}`,
      );
    }
    if (remoteRuntimeNetwork.noProxy !== undefined) {
      envParts.push(
        `${ORVLET_REMOTE_NO_PROXY_ENV_KEY}=${quotePosixShellArg(remoteRuntimeNetwork.noProxy)}`,
      );
    }
  }
  // `exec` so the login shell replaces itself with the server: one process per connection, and
  // signals/stdio lifecycle act on the server directly instead of a wrapper shell.
  const keeperArgs = keeperKey ? ` --keeper-${keeperMode} ${quotePosixShellArg(keeperKey)}` : "";
  return `${envParts.join(" ")} exec ~/.orvlet/server/node ~/.orvlet/server/orvlet-server.cjs${keeperArgs}`;
}
