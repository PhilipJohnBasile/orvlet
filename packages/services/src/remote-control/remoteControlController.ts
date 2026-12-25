/* oxlint-disable eslint(max-lines) -- The single serialized owner of remote control state: every protected change (devices, allowlist, artifact shares) must go through its one operation queue. */
// Remote control in Main (specs/remote-control.md): the switch, the listener's lifecycle, pairing,
// paired devices and the activity log. It answers the HTTPS listener as its backend and hands task
// requests to the relay; it never reads or changes task state itself. Electron-free.
import type { BrowserTabsBackend } from "./remoteControlBrowserTabs.js";
import type { RemoteBrowserChannel } from "./remoteControlBrowserChannel.js";
import { decidePeerSourceControlAccess, decideSourceControlRoute, decideLinkWork, deviceScopes, DPOP_SESSION_MAX_LIFETIME_MS, DPOP_SESSION_TTL_MS, effectiveLinkAccess, ENVIRONMENT_SCOPES, hasScope, LINK_ACCESS_SCOPES, LINK_LIFETIME_MS, linkState, PEER_LINK_MAX_LIFETIME_MS, resolveRequestedGrant, sourceControlActionKind, type EnvironmentScope, type LinkAccessMode, type PeerOutgoingLinkSummary, type PeerReadOnlyThreadSummary, type PeerResourceReport, type PeerUsageAnswer, type SourceControlAnswer, type SourceControlDeniedCode, type SourceControlRequest, type SourceControlShareLevel, type TransitivePairingBrokerRequest, type TransitivePairingBrokerResponse, type TransitivePairingDeniedCode } from "@orvlet/shared/peer-environments";
import { parseHostValue } from "./peerHostResolution.js";
import { TransitivePairingBroker } from "./peerTransitivePairing.js";
import { deviceSessionExpiryView, DpopReplayCache, evaluateDeviceRenewal, isDeviceSessionExpired } from "./peerSessionRenewal.js";
import { certificateFingerprint } from "./remoteControlCertificate.js";
import type { PeerPhoneHosts } from "./ports.js";
import {
  remoteControlConfigSchema,
  type RemoteArtifactSuggestionRequest,
  type RemoteControlActionOutcome,
  type RemoteControlActionRequest,
  type RemoteControlStartRequest,
  type RemoteControlActivityEntry,
  type RemoteControlConfig,
  type RemoteControlInterfaceOption,
  type RemoteControlState,
  type ProjectPrefsEntry,
} from "@orvlet/shared";
import {
  issueDeviceToken,
  RemoteControlPairing,
  RemoteControlRateLimiter,
  type PairingAttempt,
} from "./remoteControlAuth.js";
import {
  createRemoteControlCertificate,
  needsNewCertificate,
  type RemoteControlCertificate,
} from "./remoteControlCertificate.js";
import {
  startRemoteControlListener,
  type RemoteControlHttpBackend,
  type RemoteControlListener,
  type RemotePullRequestDetail,
  type RemotePullRequestSummary,
  type RemoteStartAnswer,
  type RemoteStartOptions,
} from "./remoteControlHttp.js";
import { resolveRemoteControlListenAddress } from "./remoteControlNetwork.js";
import type { RemoteControlRelay } from "./remoteControlRelay.js";
import { createRemotePullRequestSource, type GhRunner } from "./remoteControlPullRequests.js";
import { buildStartOptions, normalizeStartProjects, RemoteControlStartLimiter, runRemoteStart } from "./remoteControlStartTasks.js";
import {
  ARTIFACT_READ_TIMEOUT_MS,
  listForDevice,
  RemoteArtifactSuggestions,
  shareForDevice,
  upsertArtifactShare,
  withoutDevice,
  type ArtifactReadAnswer,
  type ArtifactSuggestAnswer,
  type RemoteArtifactListEntry,
  type SuggestionStatus,
} from "./remoteControlArtifactShares.js";
import {
  admitRemoteControlCredentials,
  appendActivity,
  projectRemoteControlState,
  remoteControlSentMessages,
  emptyRemoteControlData,
  type RemoteControlData,
  type RemoteControlStore,
  type RemoteDeviceRecord,
} from "./remoteControlStore.js";
import {
  RemoteControlUploads,
  type RemoteUploadAppendResult,
  type RemoteUploadBeginInput,
  type RemoteUploadFiles,
  type RemoteUploadStatus,
} from "./remoteControlUploads.js";
import {
  probeTailscale,
  runTailscaleCli,
  startTailscaleServe,
  stopTailscaleServe,
  type TailscaleRunner,
} from "./remoteControlTailscale.js";
import { formatRemoteControlHost } from "./remoteControlNetwork.js";
import { devicePhoneAccess, type PhoneRoutes } from "./remoteControlPhoneRoutes.js";
import {
  createDisabledPreviewTunnelPolicySource,
  PreviewTunnelServer,
  type PreviewTunnelBackpressureEvent,
  type PreviewTunnelPolicySource,
} from "./previewTunnelServer.js";
import type { RemoteMcpService } from "./ports.js";
import type { RemoteMcpRouter } from "./ports.js";

const MAX_DEVICES = 100;
const SUGGESTION_OUTCOME: Record<SuggestionStatus, "done" | "stale" | "refused" | "failed"> = {
  pending: "failed",
  applied: "done",
  discarded: "refused",
  stale: "stale",
  expired: "failed",
  failed: "failed",
};
const LAST_SEEN_PERSIST_MS = 60_000;

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface RemoteControlControllerDeps {
  store: RemoteControlStore;
  relay: RemoteControlRelay;
  listInterfaces(): RemoteControlInterfaceOption[];
  encryptionAvailable(): Promise<boolean>;
  /** Per-project pin, archive and icon from the settings file (row 3039); absent means no preferences. */
  projectPrefs?(): Promise<Record<string, ProjectPrefsEntry> | undefined>;
  onStateChanged(state: RemoteControlState): void;
  logger: Logger;
  now(): number;
  hostInfo(): { name: string; version: string };
  createCertificate?(address: string): Promise<RemoteControlCertificate>;
  /** Folder for resumable phone uploads (row 2683). Absent disables the upload routes. */
  uploadsPath?: string;
  /** The remote MCP endpoint (specs/remote-mcp-oauth.md); started with the listener, stopped with it. */
  remoteMcp?: RemoteMcpService;
  /** Dictation, device stream and opt-in pages (rows 3157, 3162, 3218-3220). */
  phoneRoutes?: PhoneRoutes;
  /** Runs the GitHub CLI for the phone's pull request reading (row 3051); defaults to `gh` on this Mac. */
  runGh?: GhRunner;
  /**
   * Whether the administrator allows remote access and LAN sharing (managed requirements,
   * `allowRemoteAccess`, row 3125). Absent allows. Read again on every start and change.
   */
  remoteAccessAllowed?(): Promise<boolean>;
  /** Runs the user's `tailscale` CLI (row 3153); defaults to the CLI on this Mac. */
  tailscale?: TailscaleRunner;
  /** The host's environment-owned browser tabs (row 3028); absent answers 404 and downloads nothing. */
  browserTabs?: BrowserTabsBackend & { shutdown(): Promise<void> };
  /** The Labs switch for environment links on this machine; off when absent. */
  linksEnabled?(): boolean;
  /** Saved peer environments a paired phone may cycle to (specs/remote-control.md, "Cycle host"); absent lists only this Mac. */
  peerHosts?: PeerPhoneHosts;
  /** Local-first loopback preview tunnel policy & watcher (specs/preview-loopback-tunnel.md); fail-closed disabled when absent. */
  previewTunnelPolicy?: PreviewTunnelPolicySource;
  /** Optional overrides for the loopback preview tunnel (timeouts, backpressure threshold/hook). */
  previewTunnelOptions?: {
    connectTimeoutMs?: number;
    highWaterMarkBytes?: number;
    onBackpressure?: (event: PreviewTunnelBackpressureEvent) => void;
  };
  /**
   * Optional managed-policy scope ceiling and override for transitive pairing brokering
   * (specs/peer-environments.md). Absent allows up to the caller's own scopes while remoteAccessAllowed is true.
   */
  transitivePairingPolicy?(): Promise<{ allowed: boolean; scopeCeiling?: readonly EnvironmentScope[] }>;
  /** Peer endpoints (specs/peer-environments.md); absent endpoints answer 404. */
  peer?: {
    resources(): PeerResourceReport;
    usage(): Promise<PeerUsageAnswer>;
    /** Non-secret summary of this Mac's outgoing peer links for the Machine Topology Map. */
    outgoingLinks?(): PeerOutgoingLinkSummary[];
    sourceControl: {
      /** This machine's own sharing level for linked environments. */
      level(): SourceControlShareLevel;
      /** The last verified credential time, and whether the verifier could be reached. */
      verify(): Promise<{ verifiedAt: number | null; reachable: boolean }>;
      run(request: SourceControlRequest): Promise<SourceControlAnswer>;
    };
  };
}

const ADMINISTRATOR_BLOCK_NOTE = "Remote access is not allowed by your administrator. Orvlet listens on this Mac only.";

function listenError(error: unknown, port: number): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EADDRINUSE") return `Port ${port} is already in use. Choose another port.`;
  if (code === "EADDRNOTAVAIL") return "The selected address is no longer available on this Mac.";
  if (code === "EACCES") return `Orvlet is not allowed to listen on port ${port}.`;
  return "Remote control could not start.";
}

export class RemoteControlController implements RemoteControlHttpBackend {
  private data: RemoteControlData = emptyRemoteControlData();
  /** The mapping this controller created with `tailscale serve`, if any (row 3153). */
  private tailscaleServe: { dnsName: string; httpsUrl: string } | null = null;
  private tailscaleMessage: string | null = null;
  private available: boolean | null = null;
  private protectedDataLoaded = true;
  private loadProblem: string | null = null;
  private listener: RemoteControlListener | null = null;
  private listening: { address: string; port: number } | null = null;
  private error: string | null = null;
  private readonly pairing = new RemoteControlPairing();
  private readonly transitivePairing = new TransitivePairingBroker();
  readonly dpopReplayCache = new DpopReplayCache();
  private readonly revokedDeviceIds = new Set<string>();
  private limiter = new RemoteControlRateLimiter();
  private readonly deviceAborts = new Map<string, AbortController>();
  private readonly answerChanges = new WeakMap<AbortSignal, AbortController>();
  private readonly answerAccessVersions = new Map<string, number>();
  private readonly lastPersistedSeen = new Map<string, number>();
  private operation: Promise<unknown> = Promise.resolve();
  private readonly startLimiter = new RemoteControlStartLimiter();
  private readonly suggestions: RemoteArtifactSuggestions;
  private readonly uploads: RemoteControlUploads | null;
  private readonly tunnelServer: PreviewTunnelServer;
  private blockedByAdministrator = false;

  constructor(private readonly deps: RemoteControlControllerDeps) {
    this.installPeerBackend();
    this.uploads = deps.uploadsPath ? new RemoteControlUploads(deps.uploadsPath, deps.now) : null;
    this.tunnelServer = new PreviewTunnelServer({
      policy: deps.previewTunnelPolicy ?? createDisabledPreviewTunnelPolicySource(),
      logger: deps.logger,
      ...(deps.previewTunnelOptions?.connectTimeoutMs !== undefined ? { connectTimeoutMs: deps.previewTunnelOptions.connectTimeoutMs } : {}),
      ...(deps.previewTunnelOptions?.highWaterMarkBytes !== undefined ? { highWaterMarkBytes: deps.previewTunnelOptions.highWaterMarkBytes } : {}),
      ...(deps.previewTunnelOptions?.onBackpressure ? { onBackpressure: deps.previewTunnelOptions.onBackpressure } : {}),
      onActiveCountChanged: () => this.emit(),
      onPolicyChanged: () => this.emit(),
    });
    this.suggestions = new RemoteArtifactSuggestions({
      relay: deps.relay,
      now: () => deps.now(),
      shares: () => this.data.sealed.artifactShares,
      onApplied: (shareId, versionHash) =>
        this.serialize(async () => {
          const now = this.deps.now();
          const shares = this.data.sealed.artifactShares.map((share) => (share.id === shareId ? { ...share, versionHash, updatedAt: now } : share));
          try {
            await this.save({ ...this.data, sealed: { ...this.data.sealed, artifactShares: shares } });
          } catch {
            this.deps.logger.warn("[remote-control] the shared version could not be saved");
          }
          this.emit();
        }),
      onSettled: ({ device, title, status }) =>
        this.record({
          at: this.deps.now(),
          device,
          action: "suggest",
          taskTitle: title.slice(0, 200),
          outcome: SUGGESTION_OUTCOME[status],
        }),
    });
  }

  get limits() {
    return this.deps.relay.limits;
  }

  /** Asks the windows to re-read provider limits (row 3163). */
  refreshLimits(): void {
    this.deps.relay.requestLimitsRefresh();
  }

  get tasks() {
    return this.deps.relay.tasks;
  }

  now(): number {
    return this.deps.now();
  }

  hostInfo() {
    return this.deps.hostInfo();
  }

  /** Reads the administrator's switch; when it is off, paired devices are dropped (needs the sealed data). */
  private async refreshAdministratorPolicy(): Promise<void> {
    this.blockedByAdministrator = this.deps.remoteAccessAllowed ? !(await this.deps.remoteAccessAllowed()) : false;
    await this.tunnelServer.enforcePolicyNow();
  }

  private async dropDevicesWhenBlocked(): Promise<void> {
    if (!this.blockedByAdministrator || this.data.sealed.devices.length === 0 || !this.protectedDataLoaded) return;
    for (const device of this.data.sealed.devices) this.revokedDeviceIds.add(device.id);
    this.tunnelServer.closeAll(1008, "Remote access blocked by administrator.");
    for (const abort of this.deviceAborts.values()) abort.abort();
    this.deviceAborts.clear();
    this.answerAccessVersions.clear();
    try {
      await this.save({ ...this.data, sealed: { ...this.data.sealed, devices: [], artifactShares: [] } });
      this.deps.logger.info("[remote-control] paired devices dropped by the administrator's policy");
    } catch {
      this.deps.logger.warn("[remote-control] paired devices could not be dropped");
    }
  }

  /** The addresses the user may choose now: loopback only while the administrator blocks remote access. */
  private effectiveInterfaces(): RemoteControlInterfaceOption[] {
    const all = this.deps.listInterfaces();
    return this.blockedByAdministrator ? all.filter((option) => option.kind === "loopback") : all;
  }

  /**
   * The address this listener is bound to, when it is a LAN or Tailscale address, for route learning.
   * The listener never binds a wildcard, so this is the one direct address a client can reach.
   */
  hostAddresses(): Array<{ kind: "lan" | "tailscale"; host: string; port: number }> {
    const listening = this.listening;
    if (!listening) return [];
    const option = this.deps.listInterfaces().find((candidate) => candidate.address === listening.address);
    if (!option || (option.kind !== "lan" && option.kind !== "tailscale")) return [];
    return [{ kind: option.kind, host: option.address, port: listening.port }];
  }

  /**
   * The hosts this device may cycle through (specs/remote-control.md, "Cycle host"): this Mac,
   * then each connected peer environment when both this device's grant here and this Mac's grant
   * there allow reading tasks. A linked environment never relays through here.
   */
  hostsForDevice(device: RemoteDeviceRecord): Array<{ id: string; name: string }> {
    const local = { id: "local", name: this.deps.hostInfo().name.slice(0, 64) || "This Mac" };
    if (device.link || !this.deps.peerHosts) return [local];
    if (!hasScope(deviceScopes(device.scopes), "orchestration:read")) return [local];
    const peers = this.deps.peerHosts
      .list()
      .filter((host) => host.scopes.includes("orchestration:read"))
      .slice(0, 32)
      .map((host) => ({ id: host.id, name: host.name.slice(0, 64) || "Another Mac" }));
    return [local, ...peers];
  }

  /**
   * Relays one already-authenticated task request to a peer host (specs/remote-control.md,
   * "Cycle host"). Both grants are re-checked here, at request time: this device's scope on
   * this Mac, and this Mac's scope on the target. The target then checks its own device record
   * again; its 401/403 is reported as that host refusing this Mac, never as this phone's 401.
   * Nothing is cached: the target stays the only owner of its tasks.
   */
  async hostCall(
    device: RemoteDeviceRecord,
    hostId: string,
    input: { method: "GET" | "POST"; path: string; body?: unknown; timeoutMs: number },
  ): Promise<{ status: number; body: unknown }> {
    const needed: EnvironmentScope = input.method === "GET" ? "orchestration:read" : "orchestration:operate";
    if (device.link || !hasScope(deviceScopes(device.scopes), needed)) {
      return { status: 403, body: { error: `This device was not given the ${needed} permission.` } };
    }
    const host = this.deps.peerHosts?.list().find((candidate) => candidate.id === hostId);
    if (!host) return { status: 404, body: { error: "That host is not reachable from this Mac." } };
    if (!host.scopes.includes(needed)) {
      return { status: 403, body: { error: `This Mac was not given the ${needed} permission on that host.` } };
    }
    // Row 3203 across hosts: an answer also needs this device's grant here; the target re-checks its own.
    const relayedAction = (input.body as { action?: unknown } | undefined)?.action;
    if (input.method === "POST" && relayedAction === "answer") {
      const denied = this.answerRefusal(device.id);
      if (denied) return { status: 200, body: { outcome: "refused", message: denied } };
    }
    const answer = await this.deps.peerHosts!.call(hostId, {
      method: input.method,
      path: input.path,
      timeoutMs: input.timeoutMs,
      ...(input.body !== undefined ? { body: input.body } : {}),
    });
    if (!answer.ok) return { status: 502, body: { error: "That host did not answer." } };
    if (input.method === "POST") {
      const body = answer.body as { outcome?: unknown } | null;
      const outcome: RemoteControlActionOutcome =
        body?.outcome === "done" || body?.outcome === "stale" || body?.outcome === "refused"
          ? body.outcome
          : answer.status === 200
            ? "done"
            : "failed";
      const request = input.body as { action?: unknown } | undefined;
      const action = typeof request?.action === "string" ? request.action : "start";
      // Device, host and outcome only: message and prompt text stay out of the log.
      this.deps.logger.info(`[remote-control] ${device.name}: relayed ${action} host=${hostId} outcome=${outcome}`);
      if (action === "approve" || action === "deny" || action === "answer" || action === "reply" || action === "stop" || action === "start") {
        await this.record({ at: this.deps.now(), device: device.name, action, outcome });
      }
    }
    if (answer.status === 401 || answer.status === 403) {
      return { status: 403, body: { error: "That host refused this Mac. Check the environment on your Mac." } };
    }
    if (answer.status !== 200 && answer.status !== 201 && answer.status !== 404 && answer.status !== 429) {
      return { status: 502, body: { error: "That host did not answer." } };
    }
    return { status: answer.status, body: answer.body ?? {} };
  }

  /** The local projects the owner allowed for phone starts: what the opt-in pages may reach. */
  phoneProjects(): Array<{ id: string; name: string; path: string }> {
    return this.data.sealed.startProjects.filter((project) => !project.remote).map((project) => ({ id: project.id, name: project.name, path: project.workspace }));
  }

  /** The models a window reported, for the scheduled-task editor's model picker. */
  phoneModels(): Array<{ provider: string; model: string; label: string }> {
    return this.deps.relay.models().map((model) => ({ provider: model.provider, model: model.model, label: model.providerName ? `${model.model} (${model.providerName})` : model.model }));
  }

  get phoneRoutes(): PhoneRoutes | undefined {
    return this.deps.phoneRoutes;
  }

  /**
   * Turns the opt-in phone pages and the answer-questions grant on or off for a paired device
   * (rows 3218-3220, 3203). All off by default; the change applies to the very next request, so
   * switching one off cuts access at once.
   */
  setPhoneAccess(deviceId: unknown, access: unknown): Promise<RemoteControlState> {
    return this.serialize(async () => {
      if (typeof deviceId !== "string" || (!this.protectedDataLoaded && !await this.hydrateProtectedData())) return this.emit();
      const value = access as Partial<Record<"workspace" | "schedules" | "settings" | "answerQuestions", unknown>> | null;
      if (typeof value !== "object" || value === null) throw new Error("Choose which pages this device may use.");
      const device = this.data.sealed.devices.find((candidate) => candidate.id === deviceId);
      if (!device || device.link) return this.emit();
      const next = {
        workspace: value.workspace === true,
        schedules: value.schedules === true,
        settings: value.settings === true,
        answerQuestions: value.answerQuestions === true,
      };
      await this.save({
        ...this.data,
        sealed: {
          ...this.data.sealed,
          devices: this.data.sealed.devices.map((candidate) => (candidate.id === deviceId ? { ...candidate, phoneAccess: next } : candidate)),
          activity: appendActivity(this.data.sealed.activity, { at: this.deps.now(), device: device.name, action: "phone-access", outcome: "done" }, this.deps.now()),
        },
      });
      if (devicePhoneAccess(device).answerQuestions !== next.answerQuestions) {
        const nextVersion = (this.answerAccessVersions.get(deviceId) ?? 0) + 1;
        this.answerAccessVersions.set(deviceId, nextVersion);
        const session = this.deviceAborts.get(deviceId)?.signal;
        if (session) {
          const previous = this.answerChanges.get(session);
          this.answerChanges.set(session, new AbortController());
          previous?.abort();
        }
        await this.uploads?.saveAnswerGrantVersion(deviceId, nextVersion).catch(() => {
          this.deps.logger.warn("[remote-control] answer grant version could not be saved");
        });
      }
      if (!next.workspace) this.deps.phoneRoutes?.closeDevice?.(deviceId);
      this.deps.logger.info(`[remote-control] phone pages changed for a device: workspace=${next.workspace} schedules=${next.schedules} settings=${next.settings} answerQuestions=${next.answerQuestions}`);
      return this.emit();
    });
  }

  /** Runs lifecycle changes one after another. */
  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = this.operation.then(run, run);
    this.operation = next.catch(() => undefined);
    return next;
  }

  initialize(options: { start?: boolean } = {}): Promise<RemoteControlState> {
    return this.serialize(async () => {
      await this.refreshAdministratorPolicy();
      const loaded = await this.deps.store.loadHeader();
      if (loaded.kind === "loaded") {
        this.data = { ...this.data, config: loaded.data.config, certificatePem: loaded.data.certificatePem };
        this.protectedDataLoaded = !loaded.data.hasSealed;
      }
      if (loaded.kind === "unreadable") {
        this.protectedDataLoaded = false;
        this.loadProblem = loaded.reason;
        this.deps.logger.warn(`[remote-control] ${loaded.reason}`);
      }
      if (options.start !== false && this.data.config.enabled && !this.loadProblem && await this.hydrateProtectedData()) await this.startListener();
      return this.emit();
    });
  }

  getState(): RemoteControlState {
    return projectRemoteControlState({
      data: this.data,
      available: this.available,
      protectedDataLoaded: this.protectedDataLoaded,
      error: this.error ?? this.loadProblem,
      running: this.listener !== null,
      listening: this.listening,
      pairing: this.listener ? this.pairing.current(this.deps.now()) : null,
      pairingEndedReason: this.pairing.endedReason,
      interfaces: this.effectiveInterfaces(),
      blockedByAdministrator: this.blockedByAdministrator,
      tailscaleHttps: { active: this.tailscaleServe !== null, url: this.tailscaleServe?.httpsUrl ?? null, message: this.tailscaleMessage },
      previewTunnel: {
        enabled: this.tunnelServer.lastPolicyDecision.allowed,
        blockedByAdministrator:
          this.blockedByAdministrator ||
          this.tunnelServer.lastPolicyDecision.reason === "managed-policy-disabled" ||
          this.tunnelServer.lastPolicyDecision.reason === "policy-unreadable",
        activeConnections: this.tunnelServer.activeConnectionCount,
      },
    });
  }

  /**
   * Row 3153: publishes the listener on this machine's .ts.net name through the user's own `tailscale serve`
   * (on), or removes exactly that mapping (off). Refuses with a plain reason when the CLI is absent or signed out.
   */
  setTailscaleHttps(enabled: unknown): Promise<RemoteControlState> {
    return this.serialize(async () => {
      if (typeof enabled !== "boolean") throw new Error("Choose on or off.");
      const run = this.deps.tailscale ?? runTailscaleCli;
      this.tailscaleMessage = null;
      if (!enabled) {
        await this.removeTailscaleServe(run);
        return this.emit();
      }
      if (this.blockedByAdministrator) throw new Error(ADMINISTRATOR_BLOCK_NOTE);
      if (!this.listener || !this.listening) throw new Error("Turn on remote control first.");
      if (this.tailscaleServe) return this.emit();
      const probe = await probeTailscale(run);
      if (!probe.available) {
        this.tailscaleMessage = probe.message;
        return this.emit();
      }
      try {
        const host = formatRemoteControlHost(this.listening.address, this.listening.port);
        const published = await startTailscaleServe(run, probe, host);
        this.tailscaleServe = { dnsName: probe.dnsName, httpsUrl: published.httpsUrl };
        this.listener.setExtraHost(probe.dnsName);
        this.deps.logger.info("[remote-control] Tailscale HTTPS on");
      } catch (error) {
        this.tailscaleMessage = error instanceof Error ? error.message : "Tailscale could not publish the remote control page.";
      }
      return this.emit();
    });
  }

  private async removeTailscaleServe(run: TailscaleRunner): Promise<void> {
    const current = this.tailscaleServe;
    if (!current) return;
    this.listener?.setExtraHost(null);
    this.tailscaleServe = null;
    try {
      await stopTailscaleServe(run);
      this.deps.logger.info("[remote-control] Tailscale HTTPS off");
    } catch (error) {
      this.tailscaleMessage = error instanceof Error ? error.message : "Tailscale could not remove the mapping.";
    }
  }

  private async hydrateProtectedData(): Promise<boolean> {
    const wasLoaded = this.protectedDataLoaded;
    const admitted = await admitRemoteControlCredentials(this.deps.store, this.deps.encryptionAvailable, this.data, this.protectedDataLoaded);
    this.available = admitted.available;
    this.error = admitted.error;
    if (!admitted.data) return false;
    this.data = admitted.data;
    this.loadProblem = null;
    this.protectedDataLoaded = true;
    if (!wasLoaded) await this.loadAnswerAccessVersions();
    return true;
  }

  private async loadAnswerAccessVersions(): Promise<void> {
    if (!this.uploads) return;
    await Promise.all(
      this.data.sealed.devices.map(async (device) => {
        const persisted = await this.uploads!.readAnswerGrantVersion(device.id);
        const current = this.answerAccessVersions.get(device.id) ?? 0;
        if (persisted > current) this.answerAccessVersions.set(device.id, persisted);
      }),
    );
  }

  private emit(): RemoteControlState {
    const state = this.getState();
    this.deps.onStateChanged(state);
    this.deps.relay.pushWindowStates();
    return state;
  }

  private async save(next: RemoteControlData): Promise<void> {
    if (this.loadProblem || !this.protectedDataLoaded) throw new Error("The protected remote control settings have not been loaded.");
    await this.deps.store.save(next);
    this.loadProblem = null;
    this.data = next;
  }

  configure(input: unknown): Promise<RemoteControlState> {
    return this.serialize(async () => {
      const parsed = remoteControlConfigSchema.safeParse(input);
      if (!parsed.success) throw new Error("The remote control settings are not valid.");
      const config: RemoteControlConfig = parsed.data;
      // Only the allowed names changed on a running listener: apply them without ending connections or pairing.
      const current = this.data.config;
      if (
        this.listener && config.enabled && current.enabled && config.address === current.address && config.port === current.port &&
        JSON.stringify(config.allowedHosts ?? []) !== JSON.stringify(current.allowedHosts ?? [])
      ) {
        try {
          await this.save({ ...this.data, config });
          this.listener.setAllowedHosts(config.allowedHosts ?? []);
          this.error = null;
        } catch {
          this.error = "The remote control settings could not be saved.";
        }
        return this.emit();
      }
      await this.refreshAdministratorPolicy();
      if (this.blockedByAdministrator && config.enabled) {
        // Loopback only: whatever address was chosen, the listener never leaves this Mac.
        config.address = this.effectiveInterfaces()[0]?.address ?? null;
      }
      if (config.enabled) {
        const resolved = resolveRemoteControlListenAddress(config.address, this.effectiveInterfaces());
        if (!resolved.ok) {
          this.error = resolved.error;
          return this.emit();
        }
        config.address = resolved.address;
      }
      await this.stopListener();
      if (config.enabled && !await this.hydrateProtectedData()) return this.emit();
      try {
        if (config.enabled) await this.save({ ...this.data, config });
        else {
          await this.deps.store.saveDisabledConfig(config);
          this.data = { ...this.data, config };
        }
      } catch {
        this.error = "The remote control settings could not be saved.";
        return this.emit();
      }
      this.error = null;
      if (config.enabled) await this.startListener();
      this.deps.logger.info(`[remote-control] ${config.enabled ? "on" : "off"}`);
      return this.emit();
    });
  }

  private async startListener(): Promise<void> {
    await this.refreshAdministratorPolicy();
    await this.dropDevicesWhenBlocked();
    const config = this.blockedByAdministrator
      ? { ...this.data.config, address: this.effectiveInterfaces()[0]?.address ?? null }
      : this.data.config;
    const resolved = resolveRemoteControlListenAddress(config.address, this.effectiveInterfaces());
    if (!resolved.ok) {
      this.error = resolved.error;
      return;
    }
    try {
      if (needsNewCertificate(this.data.certificatePem, resolved.address, this.deps.now()) || !this.data.sealed.privateKeyPem) {
        const extraSans = [
          ...this.effectiveInterfaces()
            .filter((option) => option.kind === "lan" || option.kind === "tailscale" || option.kind === "netbird")
            .map((option) => option.address),
          ...(config.allowedHosts ?? []).flatMap((entry) => {
            const parsed = parseHostValue(entry);
            return parsed ? [parsed.host] : [];
          }),
        ];
        const created = this.deps.createCertificate
          ? await this.deps.createCertificate(resolved.address)
          : await createRemoteControlCertificate(resolved.address, new Date(this.deps.now()), extraSans);
        await this.save({
          ...this.data,
          certificatePem: created.certificatePem,
          sealed: { ...this.data.sealed, privateKeyPem: created.privateKeyPem },
        });
      }
    } catch (error) {
      this.deps.logger.warn("[remote-control] certificate setup failed", error);
      this.error = "The certificate for remote control could not be created or saved.";
      return;
    }
    try {
      this.limiter = new RemoteControlRateLimiter();
      this.startLimiter.reset();
      this.listener = await startRemoteControlListener({
        address: resolved.address,
        port: config.port,
        certificatePem: this.data.certificatePem!,
        privateKeyPem: this.data.sealed.privateKeyPem!,
        backend: this,
        limiter: this.limiter,
        onError: (error) => this.deps.logger.warn("[remote-control] request failed", error),
      });
      this.listening = { address: resolved.address, port: this.listener.port };
      this.listener.setAllowedHosts(config.allowedHosts ?? []);
      // Loads the sealed grant file only now, after the user's enable admitted OS credentials.
      void this.deps.remoteMcp?.start().catch((error: unknown) => this.deps.logger.warn("[remote-mcp] could not start", error));
      this.error = null;
      this.deps.relay.setActive(true);
      this.deps.logger.info(`[remote-control] listening on ${resolved.kind} address, port ${this.listener.port}`);
    } catch (error) {
      this.error = listenError(error, config.port);
      this.deps.logger.warn(`[remote-control] ${this.error}`);
    }
  }

  /** Closes the listener, every connection and pending request, and ends pairing. */
  private async stopListener(): Promise<void> {
    await this.removeTailscaleServe(this.deps.tailscale ?? runTailscaleCli);
    this.pairing.cancel();
    this.transitivePairing.clear();
    this.dpopReplayCache.clear();
    this.deps.remoteMcp?.stop();
    this.suggestions.clear();
    this.tunnelServer.closeAll(1001, "Listener stopped.");
    this.deps.phoneRoutes?.closeAll?.();
    this.deps.relay.setActive(false);
    for (const abort of this.deviceAborts.values()) abort.abort();
    this.deviceAborts.clear();
    const listener = this.listener;
    this.listener = null;
    this.listening = null;
    if (listener) await listener.close();
  }

  /**
   * Opens a pairing session. `scopes` replace the default grant; none grants every permission
   * (specs/peer-environments.md, "Scoped grants"). Unknown scope names are refused.
   */
  startPairing(scopes?: readonly string[], linkCeiling?: LinkAccessMode): Promise<RemoteControlState> {
    return this.serialize(async () => {
      if (!this.listener) throw new Error("Turn on remote control first.");
      if (this.blockedByAdministrator) throw new Error(ADMINISTRATOR_BLOCK_NOTE);
      if (linkCeiling && !this.deps.linksEnabled?.()) throw new Error("Environment links are off. Turn them on in Settings → Experimental first.");
      const grant = resolveRequestedGrant(scopes);
      this.pairing.start(this.deps.now(), grant.scopes, linkCeiling);
      return this.emit();
    });
  }

  cancelPairing(): Promise<RemoteControlState> {
    return this.serialize(async () => {
      this.pairing.cancel();
      return this.emit();
    });
  }

  revokeDevice(deviceId: unknown): Promise<RemoteControlState> {
    return this.serialize(async () => {
      if (typeof deviceId !== "string" || (!this.protectedDataLoaded && !await this.hydrateProtectedData())) return this.emit();
      const device = this.data.sealed.devices.find((candidate) => candidate.id === deviceId);
      if (device) await this.removeDevice(device, "revoke");
      if (device) this.deps.phoneRoutes?.closeDevice?.(device.id);
      return this.emit();
    });
  }

  private async removeDevice(device: RemoteDeviceRecord, action: "revoke" | "signout"): Promise<void> {
    this.revokedDeviceIds.add(device.id);
    const now = this.deps.now();
    await this.save({
      ...this.data,
      sealed: {
        ...this.data.sealed,
        devices: this.data.sealed.devices.filter((candidate) => candidate.id !== device.id),
        activity: appendActivity(this.data.sealed.activity, { at: now, device: device.name, action, outcome: "done" }, now),
        // A removed device keeps no share; a share left without devices ends.
        artifactShares: withoutDevice(this.data.sealed.artifactShares, device.id),
      },
    });
    this.tunnelServer.closeDevice(device.id);
    this.deviceAborts.get(device.id)?.abort();
    this.deviceAborts.delete(device.id);
    this.answerAccessVersions.delete(device.id);
    await this.uploads?.removeDevice(device.id);
    this.deps.logger.info(`[remote-control] device ${action === "revoke" ? "revoked" : "signed out"}`);
  }

  /** Periodic housekeeping: watches, pairing expiry and a vanished address. */
  tick(): Promise<void> {
    return this.serialize(async () => {
      this.deps.relay.expireWatches();
      const now = this.deps.now();
      this.transitivePairing.pruneExpired(now);
      const expired = this.data.sealed.devices.filter((device) => isDeviceSessionExpired(device, now));
      for (const device of expired) await this.removeDevice(device, "revoke");
      if (expired.length > 0) this.emit();
      const hadPairing = this.pairing.current(this.deps.now()) !== null;
      if (this.listening) {
        const stillThere = this.deps.listInterfaces().some((option) => option.address === this.listening?.address);
        if (!stillThere) {
          await this.stopListener();
          this.error = "The selected address is no longer available on this Mac.";
          this.deps.logger.warn("[remote-control] stopped: the address went away");
          this.emit();
          return;
        }
      }
      if (hadPairing !== (this.pairing.current(this.deps.now()) !== null)) this.emit();
    });
  }

  shutdown(): Promise<void> {
    this.tunnelServer.dispose();
    this.deps.previewTunnelPolicy?.dispose?.();
    void this.deps.browserTabs?.shutdown().catch(() => undefined);
    return this.serialize(() => this.stopListener());
  }

  // ── Listener backend ──

  /** Local-first loopback preview tunnel server (specs/preview-loopback-tunnel.md). */
  get previewTunnel(): PreviewTunnelServer {
    return this.tunnelServer;
  }

  /** Re-evaluates preview tunnel settings and managed policy immediately, killing active sockets if turned off. */
  async refreshPreviewTunnelPolicy(): Promise<void> {
    await this.tunnelServer.enforcePolicyNow();
    this.emit();
  }

  /** Environment-owned browser tabs (row 3028), served while the listener runs. */
  get browserTabs(): BrowserTabsBackend | undefined {
    return this.deps.browserTabs;
  }

  /** The controlling device's clipboard/picker/download channel (row 3055), from the same tab host. */
  get browser(): RemoteBrowserChannel | undefined {
    return this.deps.browserTabs?.browser;
  }

  peerResources?: () => PeerResourceReport;
  peerUsage?: () => Promise<PeerUsageAnswer>;
  peerSourceControlStatus?: (
    device: { id: string; name: string },
  ) => Promise<{ level: string; verifiedAt: number | null } | { deniedCode: SourceControlDeniedCode; message: string }>;
  peerSourceControl?: (request: SourceControlRequest, device: { id: string; name: string }) => Promise<SourceControlAnswer>;

  /**
   * Peer endpoints (specs/peer-environments.md): a pull-request read or action for a linked environment uses
   * THIS machine's verified credential. Server-side authority enforces Labs linksEnabled, an active stored
   * peer link, stored scopes and the link's access ceiling before verifying credentials or running `gh`.
   * Caller-supplied `request.originalLevel` can only narrow below the server's ceiling, never escalate.
   * Nothing is retried here, and the request body and any credential stay out of the log.
   */
  private installPeerBackend(): void {
    const peer = this.deps.peer;
    if (!peer) return;
    this.peerResources = () => peer.resources();
    this.peerUsage = () => peer.usage();
    this.peerSourceControlStatus = async (device) => {
      const record = this.data.sealed.devices.find((candidate) => candidate.id === device.id);
      const access = decidePeerSourceControlAccess({
        labsEnabled: this.deps.linksEnabled?.() === true,
        link: record?.link ? { access: record.link.access, state: linkState({ createdAt: record.pairedAt, expiresAt: record.link.expiresAt }, this.deps.now()) } : null,
        scopes: record ? deviceScopes(record.scopes) : [],
        action: "read",
        requestedOriginalLevel: "read",
      });
      if (!access.allowed) {
        this.deps.logger.info(`[remote-control] ${device.name}: source-control status denied (${access.deniedCode})`);
        return { deniedCode: access.deniedCode, message: access.reason };
      }
      const check = await peer.sourceControl.verify();
      return { level: peer.sourceControl.level(), verifiedAt: check.verifiedAt };
    };
    this.peerSourceControl = async (request, device) => {
      const record = this.data.sealed.devices.find((candidate) => candidate.id === device.id);
      const action = sourceControlActionKind(request.op);
      const access = decidePeerSourceControlAccess({
        labsEnabled: this.deps.linksEnabled?.() === true,
        link: record?.link ? { access: record.link.access, state: linkState({ createdAt: record.pairedAt, expiresAt: record.link.expiresAt }, this.deps.now()) } : null,
        scopes: record ? deviceScopes(record.scopes) : [],
        action,
        requestedOriginalLevel: request.originalLevel,
      });
      if (!access.allowed) {
        this.deps.logger.info(`[remote-control] ${device.name}: source-control ${request.op} denied (${access.deniedCode})`);
        return { outcome: "refused", deniedCode: access.deniedCode, message: access.reason };
      }
      const check = await peer.sourceControl.verify();
      const decision = decideSourceControlRoute({
        originalLevel: access.effectiveOriginalLevel,
        permittedOriginalLevel: access.permittedLevel,
        answeringLevel: peer.sourceControl.level(),
        action,
        verifiedAt: check.verifiedAt,
        answeringReachable: check.reachable,
        now: this.deps.now(),
      });
      if (!decision.allowed) {
        this.deps.logger.info(`[remote-control] ${device.name}: source-control request refused`);
        return { outcome: "refused", message: decision.reason };
      }
      const answer = await peer.sourceControl.run(request);
      this.deps.logger.info(`[remote-control] ${device.name}: source-control ${request.op} outcome=${answer.outcome}`);
      return { ...answer, ...(decision.usedGrace ? { usedGrace: true } : {}) };
    };
  }

  /** The MCP router is reachable only while this listener is running. */
  remoteMcp(): RemoteMcpRouter | null {
    return this.listener ? (this.deps.remoteMcp?.router ?? null) : null;
  }

  mcpAuthLocked(source: string): boolean {
    return this.limiter.isAuthLocked(source, this.deps.now());
  }

  recordMcpAuthFailure(source: string): void {
    this.limiter.recordAuthFailure(source, this.deps.now());
  }

  /**
   * Spends a code of the current pairing session to approve an MCP client (row 3060): the same
   * single owner, single use and lockouts as pairing a device; no device is created.
   */
  spendPairingCodeForMcpApproval(code: string, source: string): Promise<PairingAttempt> {
    return this.serialize(async () => {
      const attempt = this.pairing.attempt(code, source, this.deps.now());
      if (attempt.ok || attempt.reason === "exhausted" || attempt.reason === "expired") this.emit();
      return attempt;
    });
  }

  /** Bounded, sanitized read-only thread summaries for linked peers (Wave 2C). */
  peerReadOnlyThreads(): { threads: PeerReadOnlyThreadSummary[]; truncated: boolean } {
    return this.deps.relay.readOnlyPeerThreads();
  }

  /** Non-secret outgoing peer link summaries for the Machine Topology Map (Wave 2C). */
  peerOutgoingLinks(): { ok: true; links: PeerOutgoingLinkSummary[] } | { ok: false; deniedCode: TransitivePairingDeniedCode; message: string } {
    if (!this.deps.linksEnabled?.()) {
      return { ok: false, deniedCode: "links-disabled", message: "Environment links are off on this machine." };
    }
    return { ok: true, links: this.deps.peer?.outgoingLinks?.() ?? [] };
  }

  /**
   * Mints a 3-minute, single-use, scope-attenuated transitive pairing code for an active `full` link
   * (specs/peer-environments.md). Audit-logged without code or token leakage.
   */
  brokerTransitivePairing(
    request: TransitivePairingBrokerRequest,
    caller: RemoteDeviceRecord,
  ): Promise<
    | { ok: true; response: TransitivePairingBrokerResponse }
    | { ok: false; deniedCode: TransitivePairingDeniedCode; message: string }
  > {
    return this.serialize(async () => {
      await this.refreshAdministratorPolicy();
      const now = this.deps.now();
      const liveCaller = this.revokedDeviceIds.has(caller.id)
        ? undefined
        : this.data.sealed.devices.find((candidate) => candidate.id === caller.id);
      const policy = this.deps.transitivePairingPolicy
        ? await this.deps.transitivePairingPolicy().catch(() => ({ allowed: false as const }))
        : { allowed: true as const };
      const policyAllowed = !this.blockedByAdministrator && policy.allowed;
      const fingerprint = this.data.certificatePem
        ? certificateFingerprint(this.data.certificatePem).replace(/:/gu, "").toLowerCase()
        : "";
      const callerLinkState = liveCaller?.link
        ? linkState({ createdAt: liveCaller.pairedAt, expiresAt: liveCaller.link.expiresAt }, now)
        : null;
      const result = this.transitivePairing.issue({
        caller: liveCaller ?? caller,
        callerLinkState: liveCaller ? callerLinkState : "revoked",
        linksEnabled: this.deps.linksEnabled?.() === true,
        policyAllowed,
        policyScopeCeiling: "scopeCeiling" in policy ? policy.scopeCeiling : undefined,
        request,
        now,
        fingerprint,
        addresses: this.hostAddresses(),
      });
      this.deps.logger.info(
        `[remote-control] ${caller.name}: transitive pairing broker purpose=${request.purpose} outcome=${result.ok ? "done" : result.deniedCode}`,
      );
      try {
        await this.save({
          ...this.data,
          sealed: {
            ...this.data.sealed,
            activity: appendActivity(
              this.data.sealed.activity,
              { at: now, device: caller.name, action: "broker-pair", outcome: result.ok ? "done" : "refused" },
              now,
            ),
          },
        });
        this.emit();
      } catch {
        // Audit save failure never leaks the code or alters the policy outcome.
      }
      return result;
    });
  }

  /** Sliding auto-renewal on authenticated traffic; strictly preserves revocation fences. */
  async maybeRenewSession(device: RemoteDeviceRecord): Promise<{ expiresAt: number; maxExpiresAt: number; renewed: boolean } | null> {
    const check = evaluateDeviceRenewal(device, this.deps.now(), {
      explicit: false,
      revoked: this.revokedDeviceIds.has(device.id),
    });
    if (!check.renewable) return null;
    if (!check.decision.renew) {
      return { expiresAt: check.decision.expiresAt, maxExpiresAt: check.decision.maxExpiresAt, renewed: false };
    }
    const result = await this.applySessionRenewal(device.id, false);
    return result.ok ? { expiresAt: result.expiresAt, maxExpiresAt: result.maxExpiresAt, renewed: result.renewed } : null;
  }

  /** Explicit session renewal (`POST /api/v1/session/renew`). */
  renewSession(
    device: RemoteDeviceRecord,
  ): Promise<{ ok: true; expiresAt: number; maxExpiresAt: number; renewed: boolean } | { ok: false; status: 400 | 401; message: string }> {
    return this.applySessionRenewal(device.id, true);
  }

  /**
   * Rebinds a DPoP direct-client session to a new proof key (`POST /api/v1/session/dpop/rotate`)
   * without re-pairing and without extending its expiry. The caller has already authenticated with
   * the old key and verified the new-key proof. Enforces a serialized Compare-And-Swap against
   * `expectedJkt` so concurrent rotations cannot overwrite each other.
   */
  rotateDpopKey(
    device: RemoteDeviceRecord,
    newJkt: string,
    expectedJkt?: string,
  ): Promise<{ ok: true; expiresAt: number; maxExpiresAt: number } | { ok: false; status: 400 | 401 | 409; message: string }> {
    return this.serialize(async () => {
      if (this.revokedDeviceIds.has(device.id)) {
        return { ok: false, status: 401, message: "This device was revoked." };
      }
      const current = this.data.sealed.devices.find((candidate) => candidate.id === device.id);
      if (!current) {
        return { ok: false, status: 401, message: "This device is not paired. Pair it again." };
      }
      if (!current.dpop) {
        return { ok: false, status: 400, message: "This session does not use DPoP." };
      }
      const priorJkt = (expectedJkt ?? device.dpop?.jkt)?.trim();
      if (!priorJkt || current.dpop.jkt !== priorJkt) {
        return { ok: false, status: 409, message: "This session's DPoP key was already rotated." };
      }
      const now = this.deps.now();
      if (isDeviceSessionExpired(current, now)) {
        return { ok: false, status: 401, message: "This session expired. Pair it again." };
      }
      const nextJkt = newJkt.trim();
      if (!/^[A-Za-z0-9_-]{16,128}$/u.test(nextJkt)) {
        return { ok: false, status: 400, message: "That DPoP key is not valid." };
      }
      if (nextJkt === current.dpop.jkt) {
        return { ok: false, status: 400, message: "That is already this session's DPoP key." };
      }
      const updatedDevices = this.data.sealed.devices.map((candidate) =>
        candidate.id === current.id && candidate.dpop
          ? { ...candidate, dpop: { ...candidate.dpop, jkt: nextJkt, rotatedAt: now } }
          : candidate,
      );
      await this.save({
        ...this.data,
        sealed: {
          ...this.data.sealed,
          devices: updatedDevices,
          activity: appendActivity(
            this.data.sealed.activity,
            { at: now, device: current.name, action: "rotate", outcome: "done" },
            now,
          ),
        },
      });
      this.deps.logger.info(`[remote-control] ${current.name}: DPoP key rotated`);
      this.emit();
      return { ok: true, expiresAt: current.dpop.expiresAt, maxExpiresAt: current.dpop.maxExpiresAt };
    });
  }

  private applySessionRenewal(
    deviceId: string,
    explicit: boolean,
  ): Promise<{ ok: true; expiresAt: number; maxExpiresAt: number; renewed: boolean } | { ok: false; status: 400 | 401; message: string }> {
    return this.serialize(async () => {
      if (this.revokedDeviceIds.has(deviceId)) {
        return { ok: false, status: 401, message: "This device was revoked." };
      }
      const current = this.data.sealed.devices.find((candidate) => candidate.id === deviceId);
      if (!current) {
        return { ok: false, status: 401, message: "This device is not paired. Pair it again." };
      }
      const now = this.deps.now();
      const check = evaluateDeviceRenewal(current, now, { explicit, revoked: false });
      if (!check.renewable) {
        return { ok: false, status: 400, message: "This session does not use sliding renewal." };
      }
      if (!check.decision.renew) {
        if (check.decision.reason === "expired" || check.decision.reason === "revoked") {
          return { ok: false, status: 401, message: "This session expired. Pair it again." };
        }
        return {
          ok: true,
          expiresAt: check.decision.expiresAt,
          maxExpiresAt: check.decision.maxExpiresAt,
          renewed: false,
        };
      }
      const { nextExpiresAt, maxExpiresAt } = check.decision;
      const updatedDevices = this.data.sealed.devices.map((candidate) => {
        if (candidate.id !== deviceId) return candidate;
        if (check.kind === "link" && candidate.link) {
          return { ...candidate, link: { ...candidate.link, expiresAt: nextExpiresAt, maxExpiresAt, renewedAt: now } };
        }
        if (check.kind === "dpop" && candidate.dpop) {
          return { ...candidate, dpop: { ...candidate.dpop, expiresAt: nextExpiresAt, maxExpiresAt, renewedAt: now } };
        }
        return candidate;
      });
      await this.save({
        ...this.data,
        sealed: {
          ...this.data.sealed,
          devices: updatedDevices,
          activity: appendActivity(
            this.data.sealed.activity,
            { at: now, device: current.name, action: "renew", outcome: "done" },
            now,
          ),
        },
      });
      this.deps.logger.info(`[remote-control] ${current.name}: ${check.kind} session renewed`);
      this.emit();
      return { ok: true, expiresAt: nextExpiresAt, maxExpiresAt, renewed: true };
    });
  }

  /** Paired devices; an expired link or DPoP session is no longer an active device. */
  devices(): readonly RemoteDeviceRecord[] {
    const now = this.deps.now();
    return this.data.sealed.devices.filter(
      (device) => !this.revokedDeviceIds.has(device.id) && !isDeviceSessionExpired(device, now),
    );
  }

  /** Why a linked environment may not do this now, or null. Phones and browsers are never gated here. */
  private linkRefusal(deviceId: string, intent: "start" | "change", taskId?: string): string | null {
    const record = this.data.sealed.devices.find((candidate) => candidate.id === deviceId);
    if (!record?.link) return null;
    const decision = decideLinkWork({
      labsEnabled: this.deps.linksEnabled?.() === true,
      state: linkState({ createdAt: record.pairedAt, expiresAt: record.link.expiresAt }, this.deps.now()),
      access: record.link.access,
      intent,
      threadStartedByLink: taskId ? this.data.sealed.linkTaskIds.includes(taskId) : undefined,
    });
    return decision.allowed ? null : decision.reason;
  }

  private rememberLinkTask(taskId: string): Promise<void> {
    return this.serialize(async () => {
      if (this.data.sealed.linkTaskIds.includes(taskId)) return;
      const next = [...this.data.sealed.linkTaskIds, taskId].slice(-500);
      try {
        await this.save({ ...this.data, sealed: { ...this.data.sealed, linkTaskIds: next } });
      } catch {
        this.data = { ...this.data, sealed: { ...this.data.sealed, linkTaskIds: next } };
      }
    });
  }

  private currentAnswerGrant(deviceId: string): { enabled: boolean; version: number } {
    const device = this.data.sealed.devices.find((entry) => entry.id === deviceId);
    return {
      enabled: !!device && devicePhoneAccess(device).answerQuestions,
      version: this.answerAccessVersions.get(deviceId) ?? 0,
    };
  }

  /** The persisted device record owns the switch. Long polls share a wake signal for this pairing. */
  answerAccess(deviceId: string): { enabled: boolean; changed: AbortSignal; version: number } {
    const session = this.deviceSignal(deviceId);
    let change = this.answerChanges.get(session);
    if (!change) {
      change = new AbortController();
      this.answerChanges.set(session, change);
    }
    const { enabled, version } = this.currentAnswerGrant(deviceId);
    return { enabled, changed: change.signal, version };
  }

  deviceSignal(deviceId: string): AbortSignal {
    let abort = this.deviceAborts.get(deviceId);
    if (!abort) {
      abort = new AbortController();
      this.deviceAborts.set(deviceId, abort);
    }
    return abort.signal;
  }

  touch(device: RemoteDeviceRecord): void {
    const now = this.deps.now();
    device.lastSeenAt = now;
    if (now - (this.lastPersistedSeen.get(device.id) ?? 0) < LAST_SEEN_PERSIST_MS) return;
    this.lastPersistedSeen.set(device.id, now);
    void this.serialize(async () => {
      try {
        await this.save({ ...this.data });
        this.emit();
      } catch {
        // Last seen is informational; a later request saves it again.
      }
    });
  }

  pair(input: { code: string; deviceName: string; source: string; link?: { access: LinkAccessMode; machine: string }; dpopJkt?: string }) {
    return this.serialize(async () => {
      const now = this.deps.now();
      if (this.pairing.isLocked(input.source, now)) {
        return { ok: false as const, reason: "locked" as const };
      }
      const brokered = this.transitivePairing.redeem(input.code, now);
      let grantedScopes: EnvironmentScope[] | undefined;
      let linkCeiling: LinkAccessMode | undefined;
      let brokeredByMachine: string | undefined;
      if (brokered.matched) {
        if (!brokered.ok) return { ok: false as const, reason: brokered.reason };
        grantedScopes = brokered.scopes;
        linkCeiling = brokered.linkCeiling;
        brokeredByMachine = brokered.brokeredByMachine;
      } else {
        const attempt = this.pairing.attempt(input.code, input.source, now);
        if (!attempt.ok) {
          if (attempt.reason === "exhausted" || attempt.reason === "expired") this.emit();
          return attempt;
        }
        grantedScopes = attempt.scopes as EnvironmentScope[] | undefined;
        linkCeiling = attempt.linkCeiling;
      }
      // A linking session only links; a plain session never links. Labs must still be on.
      if (linkCeiling && !input.link) return { ok: false as const, reason: "notLink" as const };
      if (input.link && !linkCeiling) return { ok: false as const, reason: "notLink" as const };
      if (input.link && !this.deps.linksEnabled?.()) return { ok: false as const, reason: "linksOff" as const };
      if (this.data.sealed.devices.length >= MAX_DEVICES) return { ok: false as const, reason: "exhausted" as const };
      const issued = issueDeviceToken();
      const linkAccess = input.link && linkCeiling ? effectiveLinkAccess(input.link.access, linkCeiling) : null;
      const effectiveLinkScopes = linkAccess
        ? (brokeredByMachine && grantedScopes
            ? grantedScopes.filter((scope) => LINK_ACCESS_SCOPES[linkAccess].includes(scope))
            : LINK_ACCESS_SCOPES[linkAccess])
        : undefined;
      const viaSuffix = brokeredByMachine ? ` (via ${brokeredByMachine})` : "";
      const baseName = linkAccess ? `Linked environment: ${input.link!.machine}` : input.deviceName;
      const record: RemoteDeviceRecord = {
        id: issued.deviceId,
        name: `${baseName}${viaSuffix}`.slice(0, 64),
        tokenHash: issued.tokenHash,
        pairedAt: now,
        lastSeenAt: now,
        scopes: effectiveLinkScopes ?? ((grantedScopes ?? [...ENVIRONMENT_SCOPES]) as EnvironmentScope[]),
        ...(linkAccess
          ? {
              link: {
                access: linkAccess,
                machine: input.link!.machine.slice(0, 64),
                expiresAt: now + LINK_LIFETIME_MS,
                maxExpiresAt: now + PEER_LINK_MAX_LIFETIME_MS,
              },
            }
          : {}),
        ...(!linkAccess && input.dpopJkt
          ? {
              dpop: {
                jkt: input.dpopJkt,
                expiresAt: now + DPOP_SESSION_TTL_MS,
                maxExpiresAt: now + DPOP_SESSION_MAX_LIFETIME_MS,
              },
            }
          : {}),
      };
      try {
        await this.save({
          ...this.data,
          sealed: {
            ...this.data.sealed,
            devices: [...this.data.sealed.devices, record],
            activity: appendActivity(this.data.sealed.activity, { at: now, device: record.name, action: "pair", outcome: "done" }, now),
          },
        });
      } catch {
        return { ok: false as const, reason: "noSession" as const };
      }
      this.deps.logger.info("[remote-control] device paired");
      this.emit();
      const session = deviceSessionExpiryView(record);
      return {
        ok: true as const,
        token: issued.token,
        device: { id: record.id, name: record.name },
        ...(record.link ? { link: record.link } : {}),
        ...(session ? { session: { expiresAt: session.expiresAt, maxExpiresAt: session.maxExpiresAt } } : {}),
      };
    });
  }

  signOut(device: RemoteDeviceRecord): Promise<void> {
    return this.serialize(async () => {
      await this.removeDevice(device, "signout");
      this.emit();
    });
  }

  watchTask(taskId: string) {
    return this.deps.relay.watchTask(taskId);
  }

  async beginUpload(device: { id: string }, input: RemoteUploadBeginInput): Promise<RemoteUploadStatus | null> {
    if (!this.uploads) return null;
    const grant = this.currentAnswerGrant(device.id);
    return this.uploads.begin(
      device.id,
      input,
      grant.enabled ? { answerGrantVersion: grant.version } : undefined,
    );
  }

  async uploadStatus(device: { id: string }, uploadId: string): Promise<RemoteUploadStatus | null> {
    return this.uploads?.status(device.id, uploadId) ?? null;
  }

  async appendUpload(
    device: { id: string },
    uploadId: string,
    offset: number,
    bytes: Uint8Array,
  ): Promise<RemoteUploadAppendResult> {
    return this.uploads
      ? this.uploads.append(device.id, uploadId, offset, bytes)
      : { ok: false, reason: "missing" };
  }

  async abortUpload(device: { id: string }, uploadId: string): Promise<boolean> {
    return this.uploads?.abort(device.id, uploadId) ?? false;
  }

  /** Replies already delivered or in flight by (device, task, clientRequestId); a repeat gets the first answer (row 3160). */
  private readonly replyRequests = new Map<string, Promise<{ outcome: RemoteControlActionOutcome; message?: string }>>();

  async act(taskId: string, request: RemoteControlActionRequest, device: { id: string; name: string }) {
    const requestId = request.action === "reply" ? request.clientRequestId : undefined;
    if (!requestId) return this.actOnce(taskId, request, device);
    const key = `${device.id}\u0000${taskId}\u0000${requestId}`;
    const earlier = this.replyRequests.get(key);
    if (earlier) return earlier;
    const first = this.actOnce(taskId, request, device);
    this.replyRequests.set(key, first);
    if (this.replyRequests.size > 500) {
      const oldest = this.replyRequests.keys().next().value;
      if (oldest !== undefined) this.replyRequests.delete(oldest);
    }
    // A failed or refused reply was not delivered, so the same id may be tried again.
    void first.then((result) => { if (result.outcome === "failed" || result.outcome === "refused") this.replyRequests.delete(key); }, () => this.replyRequests.delete(key));
    return first;
  }

  /**
   * Why this device may not answer a question now, or null (row 3203): the per-device Answer agent
   * questions switch, off by default, re-checked here on every answer before any window is asked.
   * The window still decides which questions take a plain answer at all; secrets stay on the Mac.
   */
  private answerRefusal(deviceId: string): string | null {
    const record = this.data.sealed.devices.find((candidate) => candidate.id === deviceId);
    return record && devicePhoneAccess(record).answerQuestions
      ? null
      : "This device may not answer questions. On your Mac, open Settings → Remote control → Phone pages to allow it.";
  }

  private async actOnce(taskId: string, request: RemoteControlActionRequest, device: { id: string; name: string }) {
    const refusal = this.linkRefusal(device.id, "change", taskId);
    if (refusal) {
      this.deps.logger.info(`[remote-control] ${device.name}: ${request.action} refused for a linked environment`);
      return { outcome: "refused" as const, message: refusal };
    }
    if (request.action === "answer") {
      const denied = this.answerRefusal(device.id);
      if (denied) {
        this.deps.logger.info(`[remote-control] ${device.name}: answer refused without the answer-questions grant`);
        return { outcome: "refused" as const, message: denied };
      }
    }
    let files: RemoteUploadFiles[] | null = null;
    if (request.uploads?.length) {
      if (request.action === "answer" && !request.interactionId) {
        return { outcome: "refused" as const, message: "Choose a question before attaching files." };
      }
      const grant = request.action === "answer" ? this.answerAccess(device.id) : undefined;
      files = (await this.uploads?.resolveCompleted(
        device.id,
        request.uploads.map((upload) => upload.uploadId),
        request.action === "answer" && request.interactionId && grant
          ? { taskId, interactionId: request.interactionId, grantVersion: grant.version }
          : undefined,
      )) ?? null;
      if (!files) {
        return { outcome: "refused" as const, message: "The uploaded file is missing or incomplete. Choose it again." };
      }
      if (request.action === "answer") {
        const denied = this.answerRefusal(device.id);
        if (denied) return { outcome: "refused" as const, message: denied };
        if (grant?.changed.aborted) return { outcome: "refused" as const, message: "Permission changed. Choose the files again." };
      }
    }
    const result = await this.deps.relay.act(taskId, request, device, undefined, files ?? undefined);
    // Ids and the outcome only: message text is private.
    this.deps.logger.info(`[remote-control] ${device.name}: ${request.action} task=${taskId} outcome=${result.outcome}`);
    await this.record({
      at: this.deps.now(),
      device: device.name,
      action: request.action,
      ...(result.taskTitle ? { taskTitle: result.taskTitle.slice(0, 200) } : {}),
      outcome: result.outcome,
      ...(result.commandId ? { commandId: result.commandId } : {}),
    });
    return { outcome: result.outcome, ...(result.message ? { message: result.message } : {}) };
  }

  /** Adds an activity entry (kept in memory when it cannot be saved). */
  private record(entry: RemoteControlActivityEntry): Promise<void> {
    const now = entry.at;
    return this.serialize(async () => {
      try {
        await this.save({
          ...this.data,
          sealed: { ...this.data.sealed, activity: appendActivity(this.data.sealed.activity, entry, now) },
        });
      } catch {
        this.data = { ...this.data, sealed: { ...this.data.sealed, activity: appendActivity(this.data.sealed.activity, entry, now) } };
      }
      this.emit();
    });
  }

  /** "Sent from …" and "Started from …" captions: replies and starts that produced a command. */
  sentMessages(): Array<{ commandId: string; device: string; started?: boolean }> {
    return remoteControlSentMessages(this.data.sealed.activity);
  }

  // ── Starting tasks (specs/remote-control.md, "Starting tasks from a paired device") ──

  /** Replaces the allowlist. Invalid input changes nothing. */
  setStartProjects(input: unknown): Promise<RemoteControlState> {
    return this.serialize(async () => {
      normalizeStartProjects(input, this.data.sealed.startProjects);
      if (!await this.hydrateProtectedData()) return this.emit();
      const next = normalizeStartProjects(input, this.data.sealed.startProjects);
      await this.save({ ...this.data, sealed: { ...this.data.sealed, startProjects: next } });
      this.deps.logger.info(`[remote-control] projects for new tasks: ${next.length}`);
      return this.emit();
    });
  }

  async startOptions(): Promise<RemoteStartOptions> {
    return buildStartOptions(this.data.sealed.startProjects, this.deps.relay, await this.deps.projectPrefs?.().catch(() => undefined));
  }

  async startTask(request: RemoteControlStartRequest, device: { id: string; name: string }): Promise<RemoteStartAnswer> {
    const refusal = this.linkRefusal(device.id, "start");
    if (refusal) {
      this.deps.logger.info(`[remote-control] ${device.name}: start refused for a linked environment`);
      return { kind: "result", outcome: "refused", message: refusal };
    }
    const isLink = this.data.sealed.devices.some((candidate) => candidate.id === device.id && candidate.link);
    const answer = await this.runStart(request, device);
    if (isLink && answer.kind === "result" && answer.outcome === "done" && answer.taskId) await this.rememberLinkTask(answer.taskId);
    return answer;
  }

  private runStart(request: RemoteControlStartRequest, device: { id: string; name: string }): Promise<RemoteStartAnswer> {
    return runRemoteStart(request, device, {
      isPaired: (deviceId) => this.data.sealed.devices.some((candidate) => candidate.id === deviceId),
      allowlist: () => this.data.sealed.startProjects,
      limiter: this.startLimiter,
      relay: this.deps.relay,
      resolveUploads: (deviceId, uploadIds) => this.uploads?.resolveCompleted(deviceId, uploadIds) ?? Promise.resolve(null),
      logger: this.deps.logger,
      now: () => this.deps.now(),
      record: (entry) => this.record(entry),
    });
  }

  // ── Pull requests for offline reading (row 3051, specs/remote-control.md "Offline pull requests") ──

  private pullRequestSource() {
    return createRemotePullRequestSource({
      allowlist: () => this.data.sealed.startProjects,
      ...(this.deps.runGh ? { runGh: this.deps.runGh } : {}),
      warn: (message) => this.deps.logger.warn(`[remote-control] ${message}`),
    });
  }

  private isPairedDevice(device: { id: string }): boolean {
    return this.data.sealed.devices.some((candidate) => candidate.id === device.id);
  }

  async listPullRequests(device: { id: string }): Promise<RemotePullRequestSummary[]> {
    return this.isPairedDevice(device) ? this.pullRequestSource().list() : [];
  }

  async readPullRequest(key: string, device: { id: string }): Promise<RemotePullRequestDetail | null> {
    return this.isPairedDevice(device) ? this.pullRequestSource().read(key) : null;
  }

  // ── Shared artifacts (specs/remote-control-shared-artifacts-row1364.md) ──

  /** Creates or updates the share of one artifact version. Invalid input changes nothing. */
  setArtifactShare(input: unknown): Promise<RemoteControlState> {
    return this.serialize(async () => {
      if (!this.protectedDataLoaded && !await this.hydrateProtectedData()) return this.emit();
      const now = this.deps.now();
      const { shares, share } = upsertArtifactShare(
        this.data.sealed.artifactShares,
        input,
        this.data.sealed.devices.map((device) => device.id),
        now,
      );
      await this.save({
        ...this.data,
        sealed: {
          ...this.data.sealed,
          artifactShares: shares,
          activity: appendActivity(this.data.sealed.activity, { at: now, device: "This Mac", action: "share", taskTitle: share.title, outcome: "done" }, now),
        },
      });
      this.deps.logger.info(`[remote-control] artifact shared with ${share.deviceIds.length} device(s)`);
      return this.emit();
    });
  }

  /** Stops sharing; the artifact, its versions and its file stay on this Mac. */
  revokeArtifactShare(shareId: unknown): Promise<RemoteControlState> {
    return this.serialize(async () => {
      if (typeof shareId !== "string" || (!this.protectedDataLoaded && !await this.hydrateProtectedData())) return this.emit();
      const share = this.data.sealed.artifactShares.find((candidate) => candidate.id === shareId);
      if (!share) return this.emit();
      const now = this.deps.now();
      await this.save({
        ...this.data,
        sealed: {
          ...this.data.sealed,
          artifactShares: this.data.sealed.artifactShares.filter((candidate) => candidate.id !== shareId),
          activity: appendActivity(this.data.sealed.activity, { at: now, device: "This Mac", action: "unshare", taskTitle: share.title, outcome: "done" }, now),
        },
      });
      this.suggestions.dropShare(shareId);
      this.deps.logger.info("[remote-control] artifact share ended");
      return this.emit();
    });
  }

  listArtifacts(device: { id: string }): RemoteArtifactListEntry[] {
    return listForDevice(this.data.sealed.artifactShares, device.id);
  }

  async readArtifact(shareId: string, device: { id: string }): Promise<ArtifactReadAnswer> {
    const share = shareForDevice(this.data.sealed.artifactShares, shareId, device.id);
    if (!share) return { kind: "notShared" };
    const result = await this.deps.relay.requestArtifact(
      {
        kind: "read",
        scope: { workspace: share.workspace, remote: share.remote, taskId: share.taskId, artifactId: share.artifactId, versionHash: share.versionHash },
      },
      ARTIFACT_READ_TIMEOUT_MS,
    );
    // The share may have ended while the window read it.
    if (!shareForDevice(this.data.sealed.artifactShares, shareId, device.id)) return { kind: "notShared" };
    if (result.outcome !== "done" || result.text === undefined) {
      return { kind: "unavailable", message: result.message ?? "This artifact is not open on your Mac." };
    }
    return {
      kind: "ok",
      body: {
        id: share.id,
        title: share.title,
        kind: share.kind,
        version: share.versionHash,
        access: share.access,
        sharedAt: share.sharedAt,
        text: result.text,
        suggestions: this.suggestions.forShare(share.id, device.id),
      },
    };
  }

  suggestArtifact(shareId: string, request: RemoteArtifactSuggestionRequest, device: { id: string; name: string }): ArtifactSuggestAnswer {
    const share = shareForDevice(this.data.sealed.artifactShares, shareId, device.id);
    if (!share) return { kind: "notShared" };
    return this.suggestions.suggest(share, request, device);
  }
}
