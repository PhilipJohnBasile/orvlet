/* oxlint-disable eslint(max-lines) -- One owner for Remote Files state: sessions, transfer queue, sync plans, jobs, publishing and forwards share the session table. */
/**
 * Remote Files on the Local Host (specs/remote-files.md).
 */
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Emitter, type Event } from "@orvlet/rpc";
import type { Client as SSHClient } from "ssh2";
import {
  DEFAULT_PUBLISH_IGNORE,
  isProtectedSyncPath,
  isSafeRelativePath,
  isWithinActiveHours,
  parseProxyJump,
  planSync,
  previewBatchRename as computeBatchRename,
  buildPublishQueue,
  remoteFilesEndpointSchema,
  SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV,
  summarizeSyncPlan,
  syncJobInputSchema,
  syncOptionsSchema,
  SYNC_TRASH_DIR,
  type BatchRenameRule,
  type MoshAvailability,
  type PortableProfilesBundle,
  type PortForwardRequest,
  type PortForwardView,
  type PublishingMapping,
  type PublishQueueItem,
  type RemoteFileEntry,
  type RemoteFilesEndpoint,
  type RemoteFilesEndpointInput,
  type RemoteFilesSessionView,
  type RemoteShellTransport,
  type SshConfirmedHostKey,
  type SyncFileState,
  type SyncJob,
  type SyncJobInput,
  type SyncOptions,
  type SyncPlanItem,
  type SyncPlanView,
  type SyncRunResult,
  type TransferConflictPolicy,
  type TransferView,
} from "@orvlet/shared";
import { atomicWritePrivateTextFile, withFileLock, type SshKnownHosts } from "@orvlet/shared/node";
import { openSshSession, readSshPrivateKey, type SshEndpoint } from "../sshConnection.js";
import {
  LocalFileSystem,
  SftpFileSystem,
  TransferCancelledError,
  WebDavFileSystem,
  copyFileBetween,
  moveLocalAcrossVolumes,
  prepareLocalPathInside,
  resolveRelative,
  walkFiles,
  type FileSystemAdapter,
} from "./fileSystems.js";
import { FTP_RECONNECTED_NOTE, FtpFileSystem, isOrvletPartialName, type FtpTimeouts } from "./ftpFileSystem.js";
import { S3FileSystem } from "./s3FileSystem.js";
import { startPortForward, type ActivePortForward } from "./portForwards.js";
import { execCapture, RemoteShells, type ShellMultiplexer, type ShellStatus } from "./remoteShells.js";
import { detectMosh, MOSH_PROBE_MAX_BYTES, MOSH_PROBE_TIMEOUT_MS } from "./moshDetection.js";
import { decodeProfileBundle, encodeProfileBundle } from "./profileBundle.js";

const PLAN_TTL_MS = 10 * 60_000;
const MAX_CONCURRENT_TRANSFERS = 2;
const JOB_TICK_MS = 60_000;

export interface RemoteFilesServiceOptions {
  /** `<Orvlet data root>/remote-files`. */
  storageDir: string;
  knownHosts?: SshKnownHosts;
  /** Starts the background job scheduler (off in tests unless asked). */
  scheduleJobs?: boolean;
  now?: () => number;
  logger?: { info(message: string, details?: unknown): void; warn(message: string, details?: unknown): void };
  /** Shorter FTP keepalive and timeouts (tests only). */
  ftpTimeouts?: Partial<FtpTimeouts>;
  /** How long "Reconnected." stays on an FTP connection (default 5 s; tests shorten it). */
  ftpReconnectedNoteMs?: number;
}

interface Session {
  view: RemoteFilesSessionView;
  fs: FileSystemAdapter;
  endpoint: RemoteFilesEndpoint;
  close(): void;
  /** SFTP only: the SSH client carrying SFTP, shells and tunnels. */
  client: SSHClient | null;
  /** Given at connect time; kept only in memory for automatic reconnection. */
  password?: string;
  closedByUser: boolean;
  reconnectTimer: NodeJS.Timeout | null;
}

interface OpenedConnection {
  fs: FileSystemAdapter;
  close(): void;
  client: SSHClient | null;
}

/** Reconnection delays (ms); the last repeats until five minutes have passed. */
const RECONNECT_DELAYS_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const RECONNECT_WINDOW_MS = 5 * 60_000;

interface TransferJob {
  view: TransferView;
  files: Array<{ from: string; to: string; size: number; mtimeMs: number }>;
  conflict: TransferConflictPolicy;
  controller: AbortController;
  /** The chosen destination folder; downloads never write outside it. */
  destinationFolder: string;
  /** Bytes already counted when this run started, so the speed covers only this run. */
  startBytes: number;
}

interface StoredPlan {
  view: SyncPlanView;
  bandwidthBytesPerSecond?: number;
}

type BaseState = Map<string, { local: SyncFileState; remote: SyncFileState }>;

class JsonFileStore<T> {
  constructor(
    private readonly path: string,
    private readonly fallback: () => T,
  ) {}
  async read(): Promise<T> {
    try {
      return JSON.parse(await readFile(this.path, "utf8")) as T;
    } catch {
      return this.fallback();
    }
  }
  async update(change: (value: T) => T | Promise<T>): Promise<T> {
    return withFileLock(this.path, async () => {
      const next = await change(await this.read());
      await atomicWritePrivateTextFile(this.path, `${JSON.stringify(next, null, 2)}\n`);
      return next;
    });
  }
}

/**
 * The Main-owned Secure Enclave agent socket for an endpoint that explicitly selected it
 * (specs/ssh-agent-secure-enclave-v153-row-1155.md). Missing socket fails closed: no fallback to
 * `SSH_AUTH_SOCK` or any other agent.
 */
function secureEnclaveAgentSocket(): string {
  const socket = process.env[SSH_SECURE_ENCLAVE_AUTH_SOCK_ENV]?.trim();
  if (!socket) throw new Error("This connection forwards the Orvlet Secure Enclave SSH agent, but that agent is not running.");
  return socket;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function nextFreeName(name: string, taken: (candidate: string) => Promise<boolean>): Promise<string> {
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  return (async () => {
    for (let index = 1; index < 10_000; index += 1) {
      const candidate = `${stem} (${index})${extension}`;
      if (!(await taken(candidate))) return candidate;
    }
    throw new Error(`No free name for ${name}`);
  })();
}

export class RemoteFilesService {
  private readonly local = new LocalFileSystem();
  private readonly sessions = new Map<string, Session>();
  /** The one timer per FTP connection that clears "Reconnected.". */
  private readonly reconnectedNoteTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly transfers = new Map<string, TransferJob>();
  private readonly plans = new Map<string, StoredPlan>();
  private readonly forwards = new Map<string, ActivePortForward>();
  private readonly runningPairs = new Set<string>();
  private readonly endpointsStore: JsonFileStore<{ endpoints: RemoteFilesEndpoint[] }>;
  private readonly jobsStore: JsonFileStore<{ jobs: SyncJob[] }>;
  private readonly publishingStore: JsonFileStore<{ mappings: Record<string, PublishingMapping> }>;
  private readonly transfersEmitter = new Emitter<TransferView[]>();
  private readonly jobsEmitter = new Emitter<SyncJob[]>();
  private readonly forwardsEmitter = new Emitter<PortForwardView[]>();
  private readonly sessionsEmitter = new Emitter<RemoteFilesSessionView[]>();
  private readonly shells = new RemoteShells(undefined, (sessionId) => this.sessions.get(sessionId)?.client ?? null);
  /** Forward requests per session, so tunnels come back after a reconnect. */
  private readonly forwardRequests = new Map<string, PortForwardRequest>();
  readonly onDidChangeTransfers = this.transfersEmitter.event;
  readonly onDidChangeSyncJobs = this.jobsEmitter.event;
  readonly onDidChangePortForwards = this.forwardsEmitter.event;
  readonly onDidChangeSessions = this.sessionsEmitter.event;
  private transferEmitTimer: NodeJS.Timeout | null = null;
  private jobTimer: NodeJS.Timeout | null = null;
  private readonly now: () => number;

  constructor(private readonly options: RemoteFilesServiceOptions) {
    this.now = options.now ?? Date.now;
    this.endpointsStore = new JsonFileStore(join(options.storageDir, "endpoints.json"), () => ({ endpoints: [] }));
    this.jobsStore = new JsonFileStore(join(options.storageDir, "jobs.json"), () => ({ jobs: [] }));
    this.publishingStore = new JsonFileStore(join(options.storageDir, "publishing.json"), () => ({ mappings: {} }));
    if (options.scheduleJobs) {
      this.jobTimer = setInterval(() => void this.runDueJobs(), JOB_TICK_MS);
      this.jobTimer.unref?.();
    }
  }

  // -------------------------------------------------------------------------------------------
  // Endpoints
  // -------------------------------------------------------------------------------------------

  async listEndpoints(): Promise<RemoteFilesEndpoint[]> {
    return (await this.endpointsStore.read()).endpoints;
  }

  async saveEndpoint(input: RemoteFilesEndpointInput): Promise<RemoteFilesEndpoint> {
    let saved: RemoteFilesEndpoint | undefined;
    await this.endpointsStore.update(({ endpoints }) => {
      const existing = input.id ? endpoints.find((endpoint) => endpoint.id === input.id) : undefined;
      const candidate = {
        ...input,
        id: existing?.id ?? randomUUID(),
        createdAt: existing?.createdAt ?? this.now(),
      };
      const parsed = remoteFilesEndpointSchema.safeParse(candidate);
      if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid endpoint");
      if (parsed.data.kind === "sftp" && parsed.data.jumpHosts) {
        const route = parseProxyJump(parsed.data.jumpHosts, parsed.data.username ?? "");
        if (route.error) throw new Error(route.error);
      }
      if (parsed.data.kind === "webdav") new WebDavFileSystem(parsed.data.url!);
      if (parsed.data.kind === "s3") new S3FileSystem({ url: parsed.data.url!, bucket: parsed.data.bucket!, credentials: { accessKeyId: "", secretAccessKey: "" } });
      saved = parsed.data as RemoteFilesEndpoint;
      return { endpoints: existing ? endpoints.map((endpoint) => (endpoint.id === saved!.id ? saved! : endpoint)) : [...endpoints, saved] };
    });
    return saved!;
  }

  async removeEndpoint({ endpointId }: { endpointId: string }): Promise<void> {
    for (const session of Array.from(this.sessions.values())) {
      if (session.endpoint.id === endpointId) await this.disconnect({ sessionId: session.view.sessionId });
    }
    await this.endpointsStore.update(({ endpoints }) => ({ endpoints: endpoints.filter((endpoint) => endpoint.id !== endpointId) }));
  }

  private async requireEndpoint(endpointId: string): Promise<RemoteFilesEndpoint> {
    const endpoint = (await this.listEndpoints()).find((item) => item.id === endpointId);
    if (!endpoint) throw new Error("This connection no longer exists.");
    return endpoint;
  }

  // -------------------------------------------------------------------------------------------
  // Sessions
  // -------------------------------------------------------------------------------------------

  private async openConnection(endpoint: RemoteFilesEndpoint, password: string | undefined, confirmedHostKeys: SshConfirmedHostKey[]): Promise<OpenedConnection> {
    if (endpoint.kind === "sftp") {
      const privateKey = await readSshPrivateKey(endpoint.privateKeyPath);
      const target: SshEndpoint = {
        host: endpoint.host!,
        port: endpoint.port ?? 22,
        username: endpoint.username!,
        ...(privateKey ? { privateKey } : {}),
        ...(password ? { password } : {}),
        ...(endpoint.forwardAgent ? { forwardAgent: true } : {}),
        ...(endpoint.forwardAgent && endpoint.forwardAgentSource === "secure-enclave" ? { agent: secureEnclaveAgentSocket() } : {}),
      };
      const route = parseProxyJump(endpoint.jumpHosts ?? "", endpoint.username ?? "");
      if (route.error) throw new Error(route.error);
      const jumpHosts: SshEndpoint[] = [];
      for (const hop of route.hops) {
        const hopKey = (await readSshPrivateKey(hop.privateKeyPath)) ?? privateKey;
        jumpHosts.push({ host: hop.host, port: hop.port, username: hop.username, ...(hopKey ? { privateKey: hopKey } : {}) });
      }
      const ssh = await openSshSession(target, {
        ...(this.options.knownHosts ? { knownHosts: this.options.knownHosts } : {}),
        confirmedHostKeys,
        jumpHosts,
      });
      const sftp = await SftpFileSystem.open(ssh.client, ssh.close).catch((error: unknown) => {
        ssh.close();
        throw new Error(`The server did not open an SFTP session: ${errorMessage(error)}`);
      });
      return { fs: sftp, close: () => sftp.close(), client: ssh.client };
    }
    if (endpoint.kind === "s3") {
      if (!password) throw new Error("An S3 connection needs its secret access key: enter it as the password.");
      const s3 = new S3FileSystem({
        url: endpoint.url!,
        bucket: endpoint.bucket!,
        ...(endpoint.region ? { region: endpoint.region } : {}),
        credentials: { accessKeyId: endpoint.username!, secretAccessKey: password },
      });
      await s3.verify();
      return { fs: s3, close: () => undefined, client: null };
    }
    if (endpoint.kind === "ftp") {
      const ftp = await FtpFileSystem.open({
        host: endpoint.host!,
        port: endpoint.port ?? 21,
        ...(endpoint.username ? { username: endpoint.username } : {}),
        ...(password ? { password } : {}),
        ...(this.options.ftpTimeouts ? { timeouts: this.options.ftpTimeouts } : {}),
      });
      return { fs: ftp, close: () => ftp.close(), client: null };
    }
    const webdav = new WebDavFileSystem(endpoint.url!, {
      ...(endpoint.username ? { username: endpoint.username } : {}),
      ...(password ? { password } : {}),
    });
    const root = await webdav.home();
    if (!(await webdav.stat(root))) throw new Error(`The WebDAV folder ${root} does not exist.`);
    return { fs: webdav, close: () => undefined, client: null };
  }

  async connect(params: { endpointId: string; password?: string; confirmedHostKeys?: SshConfirmedHostKey[] }): Promise<RemoteFilesSessionView> {
    const endpoint = await this.requireEndpoint(params.endpointId);
    const sessionId = randomUUID();
    const opened = await this.openConnection(endpoint, params.password, params.confirmedHostKeys ?? []);
    let session: Session | null = null;
    let lostWhileConnecting: string | null = null;
    if (opened.fs instanceof FtpFileSystem) {
      // Attached before the first command, so a connection lost while connecting is seen: it fails
      // the connect. Afterwards FTP reconnects on the next action and the view shows the real state
      // (specs/remote-files.md).
      opened.fs.onStateChange = (status, detail) => {
        if (!session) {
          if (status !== "connected") lostWhileConnecting ??= detail ?? status;
          return;
        }
        const current = session;
        if (!this.sessions.has(sessionId)) return;
        current.view = { ...current.view, status, ...(detail ? { statusDetail: detail } : {}) };
        this.options.logger?.info("[remote-files] FTP connection state", { endpointId: endpoint.id, status });
        this.emitSessions();
        if (status === "connected" && detail === FTP_RECONNECTED_NOTE) {
          const previous = this.reconnectedNoteTimers.get(sessionId);
          if (previous) clearTimeout(previous);
          const timer = setTimeout(() => {
            this.reconnectedNoteTimers.delete(sessionId);
            if (!this.sessions.has(sessionId) || current.view.status !== "connected" || current.view.statusDetail !== FTP_RECONNECTED_NOTE) return;
            const { statusDetail: _cleared, ...rest } = current.view;
            current.view = rest;
            this.emitSessions();
          }, this.options.ftpReconnectedNoteMs ?? 5_000);
          timer.unref?.();
          this.reconnectedNoteTimers.set(sessionId, timer);
        }
      };
      opened.fs.onWarning = (message) => this.options.logger?.warn(`[remote-files] ${message}`, { endpointId: endpoint.id });
    }
    let homePath: string;
    try {
      homePath = endpoint.initialPath?.trim() || (await opened.fs.home());
    } catch (error) {
      opened.close();
      throw error;
    }
    if (lostWhileConnecting !== null) {
      opened.close();
      throw new Error(`The FTP connection was lost while connecting: ${lostWhileConnecting}`);
    }
    const view: RemoteFilesSessionView = { sessionId, endpointId: endpoint.id, name: endpoint.name, kind: endpoint.kind, homePath, status: "connected" };
    const created: Session = { view, fs: opened.fs, endpoint, close: opened.close, client: opened.client, closedByUser: false, reconnectTimer: null, ...(params.password ? { password: params.password } : {}) };
    session = created;
    this.sessions.set(sessionId, created);
    this.watchConnection(created);
    this.options.logger?.info("[remote-files] connected", { endpointId: endpoint.id, kind: endpoint.kind });
    this.emitSessions();
    return { ...view };
  }

  /** An SSH connection that ends without a disconnect is reopened automatically. */
  private watchConnection(session: Session): void {
    const client = session.client;
    if (!client) return;
    client.on("close", () => {
      if (session.client !== client || session.closedByUser || !this.sessions.has(session.view.sessionId)) return;
      this.options.logger?.warn("[remote-files] connection lost; reconnecting", { endpointId: session.endpoint.id });
      session.client = null;
      this.shells.connectionLost(session.view.sessionId);
      for (const transfer of this.transfers.values()) {
        if (transfer.view.sessionId === session.view.sessionId && (transfer.view.state === "queued" || transfer.view.state === "running")) {
          transfer.controller.abort();
        }
      }
      void this.stopSessionForwards(session.view.sessionId, false);
      session.view = { ...session.view, status: "reconnecting", statusDetail: "The connection was lost; reconnecting…" };
      this.emitSessions();
      this.scheduleReconnect(session, 0, this.now());
    });
  }

  private scheduleReconnect(session: Session, attempt: number, startedAt: number): void {
    const delay = RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)]!;
    session.reconnectTimer = setTimeout(() => {
      session.reconnectTimer = null;
      void this.reconnect(session, attempt, startedAt);
    }, delay);
    session.reconnectTimer.unref?.();
  }

  private async reconnect(session: Session, attempt: number, startedAt: number): Promise<void> {
    if (session.closedByUser || !this.sessions.has(session.view.sessionId)) return;
    try {
      const opened = await this.openConnection(session.endpoint, session.password, []);
      if (session.closedByUser || !this.sessions.has(session.view.sessionId)) {
        opened.close();
        return;
      }
      session.fs = opened.fs;
      session.close = opened.close;
      session.client = opened.client;
      this.watchConnection(session);
      if (opened.client) {
        await this.shells.reattach(opened.client, session.view.sessionId);
        await this.restartSessionForwards(session);
      }
      session.view = { ...session.view, status: "connected", statusDetail: `Reconnected at ${new Date(this.now()).toLocaleTimeString()}.` };
      this.options.logger?.info("[remote-files] reconnected", { endpointId: session.endpoint.id, attempt: attempt + 1 });
      this.emitSessions();
    } catch (error) {
      const message = errorMessage(error);
      const hostKeyProblem = (error as { code?: string }).code === "SSH_HOST_KEY_REFUSED";
      if (hostKeyProblem || this.now() - startedAt >= RECONNECT_WINDOW_MS) {
        session.view = { ...session.view, status: "failed", statusDetail: hostKeyProblem ? message : `Could not reconnect for 5 minutes: ${message}` };
        this.shells.sessionFailed(session.view.sessionId, hostKeyProblem ? "the host key was refused" : "could not reconnect");
        this.emitSessions();
        return;
      }
      session.view = { ...session.view, status: "reconnecting", statusDetail: `Reconnecting (attempt ${attempt + 2}): ${message}` };
      this.emitSessions();
      this.scheduleReconnect(session, attempt + 1, startedAt);
    }
  }

  private async forgetSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    this.sessions.delete(sessionId);
    if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
    await this.shells.closeSession(session.client, sessionId);
    await this.stopSessionForwards(sessionId, true);
    for (const transfer of this.transfers.values()) {
      if (transfer.view.sessionId === sessionId && (transfer.view.state === "queued" || transfer.view.state === "running")) {
        transfer.controller.abort();
      }
    }
    this.emitSessions();
  }

  async disconnect({ sessionId }: { sessionId: string }): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session) session.closedByUser = true;
    const noteTimer = this.reconnectedNoteTimers.get(sessionId);
    if (noteTimer) clearTimeout(noteTimer);
    this.reconnectedNoteTimers.delete(sessionId);
    await this.forgetSession(sessionId);
    session?.close();
  }

  async listSessions(): Promise<RemoteFilesSessionView[]> {
    return Array.from(this.sessions.values()).map((session) => ({ ...session.view }));
  }

  private emitSessions(): void {
    this.sessionsEmitter.fire(Array.from(this.sessions.values()).map((session) => ({ ...session.view })));
  }

  // -------------------------------------------------------------------------------------------
  // Shells (terminal on the server)
  // -------------------------------------------------------------------------------------------

  private requireSshSession(sessionId: string): { session: Session; client: SSHClient } {
    const session = this.sessions.get(sessionId);
    if (!session || session.endpoint.kind !== "sftp") throw new Error("A terminal needs a connected SFTP (SSH) server.");
    if (!session.client) throw new Error("The connection is being restored; try again in a moment.");
    return { session, client: session.client };
  }

  async openShell(params: { sessionId: string; cols: number; rows: number; cwd?: string; persistent?: boolean; trackDirectory?: boolean; transport?: RemoteShellTransport }): Promise<{ id: string; multiplexer: ShellMultiplexer; transport: RemoteShellTransport }> {
    const { session, client } = this.requireSshSession(params.sessionId);
    const cols = Math.max(10, Math.min(1000, Math.floor(params.cols) || 80));
    const rows = Math.max(2, Math.min(500, Math.floor(params.rows) || 24));
    const transport = params.transport ?? "ssh";
    let moshOptions: { moshClientPath: string; moshServerPath: string; moshHost: string } | undefined;
    if (transport === "mosh") {
      const availability = await this.moshAvailability({ sessionId: params.sessionId });
      if (!availability.localClient || !availability.serverFound || !availability.serverPath) throw new Error(availability.explanation);
      const host = session.endpoint.host?.trim();
      if (!host) throw new Error("The SFTP server address is unavailable for Mosh.");
      moshOptions = {
        moshClientPath: availability.localClient,
        moshServerPath: availability.serverPath,
        moshHost: host,
      };
    }
    return this.shells.open(client, params.sessionId, {
      cols,
      rows,
      ...(params.cwd ? { cwd: params.cwd } : {}),
      persistent: params.persistent ?? true,
      trackDirectory: params.trackDirectory ?? true,
      transport,
      ...moshOptions,
    });
  }

  async writeShell({ id, data }: { id: string; data: string }): Promise<void> {
    this.shells.write(id, data);
  }

  async resizeShell({ id, cols, rows }: { id: string; cols: number; rows: number }): Promise<void> {
    this.shells.resize(id, Math.max(10, Math.min(1000, Math.floor(cols))), Math.max(2, Math.min(500, Math.floor(rows))));
  }

  async closeShell({ id }: { id: string }): Promise<void> {
    const sessionId = this.shells.sessionIdOf(id);
    await this.shells.close(sessionId ? this.sessions.get(sessionId)?.client ?? null : null, id);
  }

  async changeShellDirectory({ id, path }: { id: string; path: string }): Promise<{ sent: boolean }> {
    return { sent: this.shells.changeDirectory(id, path) };
  }

  onDynamicShellData(id: string): Event<string> {
    return this.shells.onData(id);
  }
  onDynamicShellExit(id: string): Event<number> {
    return this.shells.onExit(id);
  }
  onDynamicShellCwd(id: string): Event<string> {
    return this.shells.onCwd(id);
  }
  onDynamicShellStatus(id: string): Event<ShellStatus> {
    return this.shells.onStatus(id);
  }

  private fsFor(sessionId: string | null): FileSystemAdapter {
    if (sessionId === null) return this.local;
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error("The connection was closed; connect again.");
    return session.fs;
  }

  // -------------------------------------------------------------------------------------------
  // Files
  // -------------------------------------------------------------------------------------------

  async moshAvailability({ sessionId }: { sessionId: string }): Promise<MoshAvailability> {
    const session = this.sessions.get(sessionId);
    if (!session || session.endpoint.kind !== "sftp") throw new Error("Check Mosh needs a connected SFTP (SSH) server.");
    const client = session.client;
    return detectMosh({
      searchPath: process.env.PATH,
      runOnServer: (command) =>
        client
          ? execCapture(client, command, { timeoutMs: MOSH_PROBE_TIMEOUT_MS, maxBytes: MOSH_PROBE_MAX_BYTES })
          : Promise.reject(new Error("The connection is reconnecting.")),
    });
  }

  async homePath({ sessionId }: { sessionId: string | null }): Promise<string> {
    return sessionId === null ? this.local.home() : this.sessions.get(sessionId)?.view.homePath ?? this.fsFor(sessionId).home();
  }

  async listDirectory({ sessionId, path }: { sessionId: string | null; path: string }): Promise<RemoteFileEntry[]> {
    return (await this.fsFor(sessionId).list(path)).filter((entry) => !isOrvletPartialName(entry.name));
  }

  async makeDirectory({ sessionId, path }: { sessionId: string | null; path: string }): Promise<void> {
    const fs = this.fsFor(sessionId);
    if (await fs.stat(path)) throw new Error(`${path} already exists`);
    await fs.mkdirp(path);
  }

  async deleteEntry({ sessionId, path }: { sessionId: string | null; path: string }): Promise<{ trashPath?: string }> {
    if (sessionId === null) {
      const trashPath = join(this.options.storageDir, "trash", new Date(this.now()).toISOString().replace(/[:.]/gu, "-"), this.local.basename(path));
      await moveLocalAcrossVolumes(path, trashPath);
      return { trashPath };
    }
    await this.fsFor(sessionId).remove(path);
    return {};
  }

  async renameEntry({ sessionId, from, to }: { sessionId: string | null; from: string; to: string }): Promise<void> {
    await this.fsFor(sessionId).rename(from, to, false);
  }

  // -------------------------------------------------------------------------------------------
  // Transfers
  // -------------------------------------------------------------------------------------------

  async enqueueTransfer(params: {
    sessionId: string;
    direction: "upload" | "download";
    sources: string[];
    destinationFolder: string;
    conflict: TransferConflictPolicy;
  }): Promise<TransferView[]> {
    const remote = this.fsFor(params.sessionId);
    const [from, to] = params.direction === "upload" ? [this.local, remote] : [remote, this.local];
    const created: TransferView[] = [];
    for (const source of params.sources) {
      const entry = await from.stat(source);
      if (!entry) throw new Error(`${source} does not exist`);
      if (isProtectedSyncPath(from.basename(source))) throw new Error(`${source} is a protected name (.git, sync trash or a partial file) and is not transferred`);
      const destinationRoot = to.join(params.destinationFolder, from.basename(source));
      const files: TransferJob["files"] = [];
      if (entry.type === "directory") {
        for (const file of await walkFiles(from, source, [])) {
          files.push({ from: resolveRelative(from, source, file.path), to: resolveRelative(to, destinationRoot, file.path), size: file.size, mtimeMs: file.mtimeMs });
        }
      } else if (entry.type === "file") {
        files.push({ from: source, to: destinationRoot, size: entry.size, mtimeMs: entry.mtimeMs });
      } else {
        throw new Error(`${source} is not a file or folder`);
      }
      const view: TransferView = {
        id: randomUUID(),
        sessionId: params.sessionId,
        direction: params.direction,
        localPath: params.direction === "upload" ? source : destinationRoot,
        remotePath: params.direction === "upload" ? destinationRoot : source,
        state: "queued",
        bytesDone: 0,
        bytesTotal: files.reduce((sum, file) => sum + file.size, 0),
        filesDone: 0,
        filesTotal: files.length,
        bytesPerSecond: 0,
        skipped: 0,
      };
      this.transfers.set(view.id, { view, files, conflict: params.conflict, controller: new AbortController(), destinationFolder: params.destinationFolder, startBytes: 0 });
      created.push(view);
    }
    this.emitTransfers(true);
    this.pumpTransfers();
    return created.map((view) => ({ ...view }));
  }

  async listTransfers(): Promise<TransferView[]> {
    return Array.from(this.transfers.values()).map((job) => ({ ...job.view }));
  }

  async cancelTransfer({ transferId }: { transferId: string }): Promise<void> {
    const job = this.transfers.get(transferId);
    if (!job) return;
    if (job.view.state === "queued") {
      job.view.state = "cancelled";
      job.view.finishedAt = this.now();
    }
    job.controller.abort();
    this.emitTransfers(true);
  }

  /**
   * Re-queues a failed or cancelled transfer under the same id. Files finished before the stop are
   * not copied again (so a "rename" transfer cannot create duplicates); the file that was
   * interrupted starts over, because partial names are never reused.
   */
  async retryTransfer({ transferId }: { transferId: string }): Promise<TransferView> {
    const job = this.transfers.get(transferId);
    if (!job) throw new Error("That transfer is no longer in the list.");
    if (job.view.state !== "failed" && job.view.state !== "cancelled") throw new Error("Only a failed or cancelled transfer can be retried.");
    job.controller = new AbortController();
    job.view.bytesDone = job.files.slice(0, job.view.filesDone).reduce((sum, file) => sum + file.size, 0);
    job.startBytes = job.view.bytesDone;
    job.view.state = "queued";
    job.view.error = undefined;
    job.view.bytesPerSecond = 0;
    job.view.startedAt = undefined;
    job.view.finishedAt = undefined;
    const queued = { ...job.view };
    this.emitTransfers(true);
    this.pumpTransfers();
    return queued;
  }

  async clearFinishedTransfers(): Promise<void> {
    for (const [id, job] of this.transfers) {
      if (job.view.state !== "queued" && job.view.state !== "running") this.transfers.delete(id);
    }
    this.emitTransfers(true);
  }

  /** Resolves when every queued transfer finished (tests). */
  async waitForTransfers(): Promise<void> {
    while (Array.from(this.transfers.values()).some((job) => job.view.state === "queued" || job.view.state === "running")) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }

  private pumpTransfers(): void {
    const running = Array.from(this.transfers.values()).filter((job) => job.view.state === "running").length;
    const queued = Array.from(this.transfers.values()).filter((job) => job.view.state === "queued");
    for (const job of queued.slice(0, Math.max(0, MAX_CONCURRENT_TRANSFERS - running))) {
      job.view.state = "running";
      job.view.startedAt = this.now();
      void this.runTransfer(job).finally(() => {
        this.emitTransfers(true);
        this.pumpTransfers();
      });
    }
  }

  private async runTransfer(job: TransferJob): Promise<void> {
    const remote = this.sessions.get(job.view.sessionId)?.fs;
    if (!remote) {
      job.view.state = "failed";
      job.view.error = "The connection was closed.";
      job.view.finishedAt = this.now();
      return;
    }
    const [from, to] = job.view.direction === "upload" ? [this.local, remote] : [remote, this.local];
    const signal = job.controller.signal;
    try {
      for (const file of job.files.slice(job.view.filesDone)) {
        if (signal.aborted) throw new TransferCancelledError();
        let destination = file.to;
        if (to.kind === "local") await prepareLocalPathInside(job.destinationFolder, destination);
        if (await to.stat(destination)) {
          if (job.conflict === "skip") {
            job.view.skipped += 1;
            job.view.filesDone += 1;
            job.view.bytesDone += file.size;
            continue;
          }
          if (job.conflict === "rename") {
            const folder = to.dirname(destination);
            destination = to.join(folder, await nextFreeName(to.basename(destination), async (name) => Boolean(await to.stat(to.join(folder, name)))));
            if (to.kind === "local") await prepareLocalPathInside(job.destinationFolder, destination);
          }
        }
        await copyFileBetween(from, file.from, to, destination, {
          signal,
          mtimeMs: file.mtimeMs,
          sizeBytes: file.size,
          onBytes: (bytes) => {
            job.view.bytesDone += bytes;
            const elapsed = Math.max(1, this.now() - (job.view.startedAt ?? this.now()));
            job.view.bytesPerSecond = Math.round(((job.view.bytesDone - job.startBytes) / elapsed) * 1000);
            this.emitTransfers(false);
          },
        });
        job.view.filesDone += 1;
      }
      job.view.state = "done";
    } catch (error) {
      job.view.state = signal.aborted ? "cancelled" : "failed";
      if (!signal.aborted) job.view.error = errorMessage(error);
    } finally {
      job.view.finishedAt = this.now();
    }
  }

  private emitTransfers(immediate: boolean): void {
    if (immediate) {
      if (this.transferEmitTimer) clearTimeout(this.transferEmitTimer);
      this.transferEmitTimer = null;
      this.transfersEmitter.fire(Array.from(this.transfers.values()).map((job) => ({ ...job.view })));
      return;
    }
    this.transferEmitTimer ??= setTimeout(() => {
      this.transferEmitTimer = null;
      this.transfersEmitter.fire(Array.from(this.transfers.values()).map((job) => ({ ...job.view })));
    }, 200);
  }

  // -------------------------------------------------------------------------------------------
  // Sync
  // -------------------------------------------------------------------------------------------

  private pairKey(sessionId: string | null, localRoot: string, remoteRoot: string): string {
    const endpointId = sessionId === null ? "local" : this.sessions.get(sessionId)?.endpoint.id ?? sessionId;
    return createHash("sha256").update(JSON.stringify([endpointId, localRoot, remoteRoot])).digest("hex").slice(0, 32);
  }

  private baseStore(pairKey: string): JsonFileStore<{ entries: Array<[string, { local: SyncFileState; remote: SyncFileState }]> }> {
    return new JsonFileStore(join(this.options.storageDir, "sync-state", `${pairKey}.json`), () => ({ entries: [] }));
  }

  async previewSync(params: { sessionId: string | null; localRoot: string; remoteRoot: string; options: SyncOptions; bandwidthBytesPerSecond?: number }): Promise<SyncPlanView> {
    const options = syncOptionsSchema.parse(params.options);
    const remote = this.fsFor(params.sessionId);
    if (!(await this.local.stat(params.localRoot))) throw new Error(`${params.localRoot} does not exist on this Mac`);
    if (!(await remote.stat(params.remoteRoot))) throw new Error(`${params.remoteRoot} does not exist`);
    const [localFiles, remoteFiles] = await Promise.all([walkFiles(this.local, params.localRoot, options.ignore), walkFiles(remote, params.remoteRoot, options.ignore)]);
    const base: BaseState | undefined =
      options.direction === "two-way"
        ? new Map((await this.baseStore(this.pairKey(params.sessionId, params.localRoot, params.remoteRoot)).read()).entries)
        : undefined;
    const items = planSync(localFiles, remoteFiles, options, base);
    const view: SyncPlanView = {
      planId: randomUUID(),
      createdAt: this.now(),
      localRoot: params.localRoot,
      remoteRoot: params.remoteRoot,
      sessionId: params.sessionId,
      options,
      items,
      summary: summarizeSyncPlan(items),
    };
    this.plans.set(view.planId, { view, ...(params.bandwidthBytesPerSecond ? { bandwidthBytesPerSecond: params.bandwidthBytesPerSecond } : {}) });
    return view;
  }

  async applySync({ planId }: { planId: string }): Promise<SyncRunResult> {
    const stored = this.plans.get(planId);
    if (!stored) throw new Error("This preview is no longer available; preview again.");
    this.plans.delete(planId);
    const plan = stored.view;
    if (this.now() - plan.createdAt > PLAN_TTL_MS) throw new Error("This preview is older than 10 minutes; preview again.");
    const pair = this.pairKey(plan.sessionId, plan.localRoot, plan.remoteRoot);
    if (this.runningPairs.has(pair)) throw new Error("A sync of these folders is already running.");
    this.runningPairs.add(pair);
    try {
      return await this.executePlan(plan, pair, stored.bandwidthBytesPerSecond);
    } finally {
      this.runningPairs.delete(pair);
    }
  }

  private async executePlan(plan: SyncPlanView, pair: string, bandwidthBytesPerSecond?: number): Promise<SyncRunResult> {
    const remote = this.fsFor(plan.sessionId);
    const runId = new Date(this.now()).toISOString().replace(/[:.]/gu, "-");
    const result: SyncRunResult = {
      runId,
      planId: plan.planId,
      startedAt: this.now(),
      finishedAt: 0,
      copied: 0,
      deleted: 0,
      skippedChanged: 0,
      conflicts: plan.summary.conflict,
      errors: [],
      trash: {},
    };
    const side = (target: "local" | "remote") =>
      target === "local" ? { fs: this.local as FileSystemAdapter, root: plan.localRoot } : { fs: remote, root: plan.remoteRoot };
    const trashFor = (target: "local" | "remote", relative: string) => {
      const { fs, root } = side(target);
      const trashRoot = fs.join(root, SYNC_TRASH_DIR, runId);
      result.trash[target] = trashRoot;
      return resolveRelative(fs, trashRoot, relative);
    };
    for (const item of plan.items) {
      if (item.action !== "create" && item.action !== "update" && item.action !== "delete") continue;
      const target = item.target!;
      const source = target === "remote" ? "local" : "remote";
      const to = side(target);
      const destinationPath = resolveRelative(to.fs, to.root, item.path);
      let stagedPath: string | null = null;
      try {
        if (isProtectedSyncPath(item.path)) throw new Error("Protected path (.git, sync trash or a partial file); never synced");
        // Writes on this Mac never leave the synced root (specs/remote-files.md, "Untrusted servers").
        const guard = (path: string) => (to.fs.kind === "local" ? prepareLocalPathInside(to.root, path) : Promise.resolve());
        await guard(destinationPath);
        if (item.action === "delete") {
          const current = await to.fs.stat(destinationPath);
          const expected = target === "local" ? item.local : item.remote;
          if (!current || current.size !== expected?.size || Math.abs(current.mtimeMs - (expected?.mtimeMs ?? 0)) >= 2000) {
            result.skippedChanged += 1;
            continue;
          }
          const trashPath = trashFor(target, item.path);
          await guard(trashPath);
          await to.fs.rename(destinationPath, trashPath, false);
          result.deleted += 1;
          continue;
        }
        const from = side(source);
        const sourcePath = resolveRelative(from.fs, from.root, item.path);
        const expected = source === "local" ? item.local : item.remote;
        const current = await from.fs.stat(sourcePath);
        if (!current || !expected || current.size !== expected.size || Math.abs(current.mtimeMs - expected.mtimeMs) >= 2000) {
          result.skippedChanged += 1;
          continue;
        }
        // Stage next to the destination, move the old file to the trash, then rename into place.
        const staged = to.fs.join(to.fs.dirname(destinationPath), `.${to.fs.basename(destinationPath)}.orvlet-partial-staged-${runId}`);
        await guard(staged);
        stagedPath = staged;
        await copyFileBetween(from.fs, sourcePath, to.fs, staged, {
          mtimeMs: current.mtimeMs,
          sizeBytes: current.size,
          ...(bandwidthBytesPerSecond ? { bandwidthBytesPerSecond } : {}),
        });
        if (await to.fs.stat(destinationPath)) {
          const trashPath = trashFor(target, item.path);
          await guard(trashPath);
          await to.fs.rename(destinationPath, trashPath, false);
        }
        await to.fs.rename(staged, destinationPath, true);
        stagedPath = null;
        result.copied += 1;
      } catch (error) {
        // A failed copy never leaves its staged file behind.
        if (stagedPath && (await to.fs.stat(stagedPath).catch(() => null))) await to.fs.remove(stagedPath).catch(() => undefined);
        result.errors.push({ path: item.path, error: errorMessage(error) });
      }
    }
    if (plan.options.direction === "two-way") {
      await this.recordBase(plan, pair, remote);
    }
    result.finishedAt = this.now();
    this.options.logger?.info("[remote-files] sync applied", { copied: result.copied, deleted: result.deleted, errors: result.errors.length });
    return result;
  }

  private async recordBase(plan: SyncPlanView, pair: string, remote: FileSystemAdapter): Promise<void> {
    const [localFiles, remoteFiles] = await Promise.all([walkFiles(this.local, plan.localRoot, plan.options.ignore), walkFiles(remote, plan.remoteRoot, plan.options.ignore)]);
    const remoteMap = new Map(remoteFiles.map((file) => [file.path, file] as const));
    const previous = new Map((await this.baseStore(pair).read()).entries);
    const entries: Array<[string, { local: SyncFileState; remote: SyncFileState }]> = [];
    for (const file of localFiles) {
      const other = remoteMap.get(file.path);
      if (other) entries.push([file.path, { local: file, remote: other }]);
    }
    // A deletion that was not propagated (delete orphans off) stays remembered, so the file is not recreated.
    for (const item of plan.items) {
      if (item.action === "skip" && /delete orphans is off/u.test(item.reason)) {
        const kept = previous.get(item.path);
        if (kept) entries.push([item.path, kept]);
      }
    }
    await this.baseStore(pair).update(() => ({ entries }));
  }

  // -------------------------------------------------------------------------------------------
  // Jobs
  // -------------------------------------------------------------------------------------------

  async listSyncJobs(): Promise<SyncJob[]> {
    return (await this.jobsStore.read()).jobs;
  }

  async saveSyncJob(input: SyncJobInput): Promise<SyncJob> {
    const parsed = syncJobInputSchema.parse(input);
    if (parsed.endpointId) await this.requireEndpoint(parsed.endpointId);
    let saved: SyncJob | undefined;
    const next = await this.jobsStore.update(({ jobs }) => {
      const existing = parsed.id ? jobs.find((job) => job.id === parsed.id) : undefined;
      saved = {
        ...parsed,
        id: existing?.id ?? randomUUID(),
        createdAt: existing?.createdAt ?? this.now(),
        ...(existing?.lastRun ? { lastRun: existing.lastRun } : {}),
      } as SyncJob;
      return { jobs: existing ? jobs.map((job) => (job.id === saved!.id ? saved! : job)) : [...jobs, saved] };
    });
    this.jobsEmitter.fire(next.jobs);
    return saved!;
  }

  async removeSyncJob({ jobId }: { jobId: string }): Promise<void> {
    const next = await this.jobsStore.update(({ jobs }) => ({ jobs: jobs.filter((job) => job.id !== jobId) }));
    this.jobsEmitter.fire(next.jobs);
  }

  async runSyncJob({ jobId, password }: { jobId: string; password?: string }): Promise<SyncRunResult> {
    const job = (await this.listSyncJobs()).find((item) => item.id === jobId);
    if (!job) throw new Error("This sync job no longer exists.");
    return this.runJob(job, { password, interactive: true });
  }

  private async sessionForEndpoint(endpointId: string, password: string | undefined, interactive: boolean): Promise<{ sessionId: string; temporary: boolean }> {
    const existing = Array.from(this.sessions.values()).find((session) => session.endpoint.id === endpointId);
    if (existing) return { sessionId: existing.view.sessionId, temporary: false };
    const endpoint = await this.requireEndpoint(endpointId);
    const needsPassword = endpoint.kind === "s3" || ((endpoint.kind === "webdav" || endpoint.kind === "ftp") && Boolean(endpoint.username));
    if (!interactive && needsPassword) {
      throw new Error("Not run automatically: this connection needs a password; connect it first.");
    }
    const view = await this.connect({ endpointId, ...(password ? { password } : {}) });
    return { sessionId: view.sessionId, temporary: true };
  }

  private async runJob(job: SyncJob, context: { password?: string; interactive: boolean }): Promise<SyncRunResult> {
    let session: { sessionId: string; temporary: boolean } | null = null;
    try {
      session = job.endpointId === null ? null : await this.sessionForEndpoint(job.endpointId, context.password, context.interactive);
      const plan = await this.previewSync({
        sessionId: session?.sessionId ?? null,
        localRoot: job.localRoot,
        remoteRoot: job.remoteRoot,
        options: job.options,
        ...(job.bandwidthKBps ? { bandwidthBytesPerSecond: job.bandwidthKBps * 1024 } : {}),
      });
      const result = await this.applySync({ planId: plan.planId });
      await this.recordJobRun(job.id, result);
      return result;
    } catch (error) {
      const failed: SyncRunResult & { note?: string } = {
        runId: new Date(this.now()).toISOString(),
        planId: "",
        startedAt: this.now(),
        finishedAt: this.now(),
        copied: 0,
        deleted: 0,
        skippedChanged: 0,
        conflicts: 0,
        errors: [{ path: "", error: errorMessage(error) }],
        trash: {},
        note: errorMessage(error),
      };
      await this.recordJobRun(job.id, failed);
      if (context.interactive) throw error;
      return failed;
    } finally {
      if (session?.temporary) await this.disconnect({ sessionId: session.sessionId });
    }
  }

  private async recordJobRun(jobId: string, result: SyncRunResult & { note?: string }): Promise<void> {
    const next = await this.jobsStore.update(({ jobs }) => ({ jobs: jobs.map((job) => (job.id === jobId ? { ...job, lastRun: result } : job)) }));
    this.jobsEmitter.fire(next.jobs);
  }

  /** Runs automatic jobs whose interval elapsed (called every minute; exposed for tests). */
  async runDueJobs(): Promise<void> {
    const hour = new Date(this.now()).getHours();
    for (const job of await this.listSyncJobs()) {
      if (!job.automatic || !isWithinActiveHours(job.activeHours, hour)) continue;
      const last = job.lastRun?.startedAt ?? 0;
      if (this.now() - last < job.intervalMinutes * 60_000) continue;
      await this.runJob(job, { interactive: false }).catch((error: unknown) => this.options.logger?.warn("[remote-files] job failed", errorMessage(error)));
    }
  }

  // -------------------------------------------------------------------------------------------
  // Publishing
  // -------------------------------------------------------------------------------------------

  private manifestStore(workspaceKey: string) {
    const key = createHash("sha256").update(workspaceKey).digest("hex").slice(0, 32);
    return new JsonFileStore<{ entries: Array<[string, { local: SyncFileState; remote: SyncFileState }]> }>(
      join(this.options.storageDir, "publish-manifests", `${key}.json`),
      () => ({ entries: [] }),
    );
  }

  async getPublishingMapping({ workspaceKey }: { workspaceKey: string }): Promise<PublishingMapping | null> {
    return (await this.publishingStore.read()).mappings[workspaceKey] ?? null;
  }

  async setPublishingMapping({ mapping, workspaceKey }: { mapping: PublishingMapping | null; workspaceKey: string }): Promise<void> {
    if (mapping) {
      await this.requireEndpoint(mapping.endpointId);
      if (!mapping.localRoot || !mapping.remoteRoot) throw new Error("A publishing mapping needs a local and a remote folder.");
    }
    await this.publishingStore.update(({ mappings }) => {
      const next = { ...mappings };
      if (mapping) next[workspaceKey] = { ...mapping, workspaceKey, ignore: mapping.ignore.length > 0 ? mapping.ignore : DEFAULT_PUBLISH_IGNORE };
      else delete next[workspaceKey];
      return { mappings: next };
    });
  }

  private async requireMapping(workspaceKey: string, sessionId: string): Promise<{ mapping: PublishingMapping; remote: FileSystemAdapter }> {
    const mapping = await this.getPublishingMapping({ workspaceKey });
    if (!mapping) throw new Error("This project has no publishing mapping.");
    const session = this.sessions.get(sessionId);
    if (!session || session.endpoint.id !== mapping.endpointId) throw new Error("Connect to the mapping's server first.");
    return { mapping, remote: session.fs };
  }

  async listPublishQueue({ workspaceKey, sessionId }: { workspaceKey: string; sessionId: string }): Promise<PublishQueueItem[]> {
    const { mapping, remote } = await this.requireMapping(workspaceKey, sessionId);
    const localFiles = await walkFiles(this.local, mapping.localRoot, mapping.ignore);
    const remoteFiles = (await remote.stat(mapping.remoteRoot)) ? await walkFiles(remote, mapping.remoteRoot, mapping.ignore) : [];
    const manifest = new Map((await this.manifestStore(workspaceKey).read()).entries);
    return buildPublishQueue(localFiles, remoteFiles, manifest, mapping.ignore);
  }

  async publish({ workspaceKey, sessionId, paths }: { workspaceKey: string; sessionId: string; paths: string[] }): Promise<SyncRunResult> {
    const { mapping, remote } = await this.requireMapping(workspaceKey, sessionId);
    const result: SyncRunResult = { runId: randomUUID(), planId: "", startedAt: this.now(), finishedAt: 0, copied: 0, deleted: 0, skippedChanged: 0, conflicts: 0, errors: [], trash: {} };
    const published: Array<[string, { local: SyncFileState; remote: SyncFileState }]> = [];
    for (const relative of paths) {
      if (!isSafeRelativePath(relative) || isProtectedSyncPath(relative)) {
        result.errors.push({ path: relative, error: "Invalid path" });
        continue;
      }
      try {
        const localPath = resolveRelative(this.local, mapping.localRoot, relative);
        const remotePath = resolveRelative(remote, mapping.remoteRoot, relative);
        const localEntry = await this.local.stat(localPath);
        if (!localEntry || localEntry.type !== "file") throw new Error("The local file no longer exists");
        await copyFileBetween(this.local, localPath, remote, remotePath, { mtimeMs: localEntry.mtimeMs });
        const remoteEntry = await remote.stat(remotePath);
        published.push([relative, { local: { path: relative, size: localEntry.size, mtimeMs: localEntry.mtimeMs }, remote: { path: relative, size: remoteEntry?.size ?? localEntry.size, mtimeMs: remoteEntry?.mtimeMs ?? localEntry.mtimeMs } }]);
        result.copied += 1;
      } catch (error) {
        result.errors.push({ path: relative, error: errorMessage(error) });
      }
    }
    await this.manifestStore(workspaceKey).update(({ entries }) => {
      const map = new Map(entries);
      for (const [path, value] of published) map.set(path, value);
      return { entries: [...map] };
    });
    result.finishedAt = this.now();
    return result;
  }

  // -------------------------------------------------------------------------------------------
  // Batch rename
  // -------------------------------------------------------------------------------------------

  async previewBatchRename(params: { sessionId: string | null; folder: string; names: string[]; rule: BatchRenameRule }) {
    const existing = (await this.fsFor(params.sessionId).list(params.folder)).map((entry) => entry.name);
    const missing = params.names.filter((name) => !existing.includes(name));
    if (missing.length > 0) return { items: [], error: `Not in this folder: ${missing.slice(0, 3).join(", ")}` };
    return computeBatchRename(params.names, params.rule, existing);
  }

  async applyBatchRename(params: { sessionId: string | null; folder: string; names: string[]; rule: BatchRenameRule }): Promise<{ renamed: number }> {
    const preview = await this.previewBatchRename(params);
    if (preview.error) throw new Error(preview.error);
    const problem = preview.items.find((item) => item.problem);
    if (problem) throw new Error(`${problem.from}: ${problem.problem}`);
    const fs = this.fsFor(params.sessionId);
    const changes = preview.items.filter((item) => item.from !== item.to);
    const token = randomUUID().slice(0, 8);
    const staged: Array<{ from: string; temp: string; to: string }> = [];
    const done: Array<{ from: string; to: string }> = [];
    try {
      // Phase 1: temporary names (so swaps and cycles work).
      for (const [index, change] of changes.entries()) {
        const temp = fs.join(params.folder, `.orvlet-rename-${token}-${index}`);
        await fs.rename(fs.join(params.folder, change.from), temp, false);
        staged.push({ from: change.from, temp, to: change.to });
      }
      // Phase 2: final names.
      for (const item of Array.from(staged)) {
        await fs.rename(item.temp, fs.join(params.folder, item.to), false);
        done.push({ from: item.from, to: item.to });
        staged.splice(staged.indexOf(item), 1);
      }
    } catch (error) {
      // Roll back: final names first, then temporary names.
      for (const item of done.reverse()) {
        await fs.rename(fs.join(params.folder, item.to), fs.join(params.folder, item.from), false).catch(() => undefined);
      }
      for (const item of staged) {
        await fs.rename(item.temp, fs.join(params.folder, item.from), false).catch(() => undefined);
      }
      throw new Error(`Renaming failed and was rolled back: ${errorMessage(error)}`);
    }
    return { renamed: changes.length };
  }

  // -------------------------------------------------------------------------------------------
  // Port forwards
  // -------------------------------------------------------------------------------------------

  async startPortForward(request: PortForwardRequest): Promise<PortForwardView> {
    const session = this.sessions.get(request.sessionId);
    if (!session || !(session.fs instanceof SftpFileSystem)) throw new Error("Port forwarding needs a connected SFTP (SSH) server.");
    if (!Number.isInteger(request.bindPort) || request.bindPort < 0 || request.bindPort > 65535) throw new Error("Invalid port");
    const forward = await startPortForward(session.fs.sshClient, request, () => this.emitForwards());
    this.forwards.set(forward.view.id, forward);
    // Remember the actual port so a reconnect restores the same listener.
    this.forwardRequests.set(forward.view.id, { ...request, bindPort: forward.view.bindPort });
    this.emitForwards();
    return { ...forward.view };
  }

  private async stopSessionForwards(sessionId: string, forget: boolean): Promise<void> {
    for (const [id, forward] of Array.from(this.forwards)) {
      if (forward.view.sessionId !== sessionId) continue;
      await forward.stop().catch(() => undefined);
      if (forget) {
        this.forwards.delete(id);
        this.forwardRequests.delete(id);
      }
    }
    this.emitForwards();
  }

  private async restartSessionForwards(session: Session): Promise<void> {
    if (!session.client) return;
    for (const [id, request] of Array.from(this.forwardRequests)) {
      if (request.sessionId !== session.view.sessionId) continue;
      try {
        const restarted = await startPortForward(session.client, request, () => this.emitForwards());
        restarted.view.id = id;
        this.forwards.set(id, restarted);
      } catch (error) {
        const previous = this.forwards.get(id);
        if (previous) {
          previous.view.state = "failed";
          previous.view.error = `Could not restore after reconnecting: ${errorMessage(error)}`;
        }
      }
    }
    this.emitForwards();
  }

  async stopPortForward({ forwardId }: { forwardId: string }): Promise<void> {
    const forward = this.forwards.get(forwardId);
    if (!forward) return;
    this.forwards.delete(forwardId);
    this.forwardRequests.delete(forwardId);
    await forward.stop();
    this.emitForwards();
  }

  async listPortForwards(): Promise<PortForwardView[]> {
    return Array.from(this.forwards.values()).map((forward) => ({ ...forward.view }));
  }

  private emitForwards(): void {
    this.forwardsEmitter.fire(Array.from(this.forwards.values()).map((forward) => ({ ...forward.view })));
  }

  // -------------------------------------------------------------------------------------------
  // Portable profiles
  // -------------------------------------------------------------------------------------------

  async exportProfiles(params: { endpointIds: string[]; password?: string; passwords?: Record<string, string> }): Promise<PortableProfilesBundle> {
    const endpoints = (await this.listEndpoints()).filter((endpoint) => params.endpointIds.includes(endpoint.id));
    if (endpoints.length === 0) throw new Error("Choose at least one connection to export.");
    return encodeProfileBundle(endpoints, {
      ...(params.password !== undefined ? { password: params.password } : {}),
      ...(params.password !== undefined && params.passwords ? { passwords: params.passwords } : {}),
    });
  }

  async readProfiles(params: { bundle?: unknown; path?: string; password?: string }) {
    let bundle = params.bundle;
    if (params.path !== undefined) {
      const entry = await this.local.stat(params.path);
      if (!entry || entry.type !== "file") throw new Error("Choose a profiles file.");
      if (entry.size > 1024 * 1024) throw new Error("This file is too large to be a profiles file.");
      try {
        bundle = JSON.parse(await readFile(params.path, "utf8"));
      } catch {
        throw new Error("This is not an Orvlet connection profiles file.");
      }
    }
    return decodeProfileBundle(bundle, params.password);
  }

  async importProfiles({ endpoints }: { endpoints: RemoteFilesEndpoint[] }): Promise<{ added: RemoteFilesEndpoint[]; idMap: Record<string, string> }> {
    const added: RemoteFilesEndpoint[] = [];
    const idMap: Record<string, string> = {};
    await this.endpointsStore.update(({ endpoints: current }) => {
      const next = [...current];
      for (const raw of endpoints) {
        const parsed = remoteFilesEndpointSchema.safeParse(raw);
        if (!parsed.success) throw new Error(`A profile is not valid: ${parsed.error.issues[0]?.message ?? "invalid"}`);
        const clash = next.some((endpoint) => endpoint.id === parsed.data.id);
        // A foreign bundle never turns on agent forwarding; the user enables it per connection.
        const { forwardAgent: _forwardAgent, forwardAgentSource: _forwardAgentSource, ...imported } = parsed.data as RemoteFilesEndpoint;
        const endpoint: RemoteFilesEndpoint = clash
          ? { ...imported, id: randomUUID(), name: `${parsed.data.name} (imported)` }
          : imported;
        idMap[parsed.data.id] = endpoint.id;
        next.push(endpoint);
        added.push(endpoint);
      }
      return { endpoints: next };
    });
    return { added, idMap };
  }

  // -------------------------------------------------------------------------------------------

  async dispose(): Promise<void> {
    if (this.jobTimer) clearInterval(this.jobTimer);
    this.jobTimer = null;
    for (const job of this.transfers.values()) job.controller.abort();
    for (const sessionId of Array.from(this.sessions.keys())) await this.disconnect({ sessionId });
    this.transfersEmitter.dispose();
    this.jobsEmitter.dispose();
    this.forwardsEmitter.dispose();
    this.sessionsEmitter.dispose();
  }
}

export type { SyncPlanItem };
