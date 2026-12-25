// Saved peer environments in Main (specs/peer-environments.md): pairing with another Orvlet, ordered
// routes with failover and re-checks, learned routes, per-environment choices. Electron-free: the
// network, clock and timers are injected. Main owns native processes, not task state; nothing here
// reads or changes a task.
import { randomUUID } from "node:crypto";
import {
  type ClientTransitivePairingResult,
  type PeerEnvironmentsQueryResult,
  type PeerOutgoingLinkSummary,
  type PeerResourceReport,
  type PeerUsageAnswer,
  type RemoteThreadsReadOnlyResult,
  mayRecheckRoutes,
  peerEnvironmentsActionSchema,
  type PeerEnvironmentsAction,
  type PeerEnvironmentsState,
  type RouteRecheckReason,
} from "@orvlet/shared/peer-environments";
import type { DelegationService } from "./delegationService.js";
import { buildPairedEnvironmentUpdate, hasActiveWatchTargets, pairWithHost, syncAfterManagerChange, type Live } from "./peerEnvironmentActions.js";
import { callThroughRoute, resolveActivePeerRouteTarget } from "./peerEnvironmentCall.js";
import type { PeerInsights } from "./peerEnvironmentInsights.js";
import {
  emptyPeerEnvironmentFile,
  type PeerEnvironmentFile,
  type PeerEnvironmentStore,
  type StoredEnvironment,
} from "./peerEnvironmentStore.js";
import { buildPeerState } from "./peerEnvironmentView.js";
import {
  createLiveEnvironment,
  createServiceDelegations,
  createServiceInsights,
  dispatchPeerEnvironmentAction,
} from "./peerEnvironmentWiring.js";
import { PeerNetworkWatcher } from "./peerNetworkWatcher.js";
import { listPeerRemoteThreadsReadOnly } from "./peerReadOnlyThreadsClient.js";
import {
  pinnedJsonRequest,
  type PinnedRequestInput,
  type PinnedResponse,
  type RouteProbe,
} from "./peerRoutes.js";
import {
  adoptObservedLinkExpiry,
  buildOutgoingLinkSummaries,
  requestTransitivePairingCode,
} from "./peerTransitiveClient.js";

type Logger = { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };

export interface PeerEnvironmentServiceDeps {
  store: PeerEnvironmentStore;
  logger: Logger;
  now: () => number;
  /** This machine's name, sent as the device name when pairing. */
  machineName: () => string;
  /** The network interfaces now, to notice a network change. */
  interfaces: () => Record<string, ReadonlyArray<{ address: string; internal?: boolean }>>;
  onChanged: (state: PeerEnvironmentsState) => void;
  request?: (input: PinnedRequestInput) => Promise<PinnedResponse>;
  probe?: RouteProbe;
  probeTimeoutMs?: number;
  newId?: () => string;
  /** This Mac's CPU and memory use, 0..1 each; null when it cannot be measured. */
  localResources?: () => PeerResourceReport;
  /** Names of the projects open on this Mac (grouped checkouts, row 3063). */
  localProjectNames?: () => Promise<string[]>;
  /** This Mac's own usage totals, from its provider-native history. */
  localUsage?: () => Promise<PeerUsageAnswer>;
  /** Where the durable delegation journal lives; absent disables delegation. */
  delegationsPath?: string;
  delegationPollMs?: number;
  /** Called after an environment is removed so dependent resources (e.g. port forwards) close cleanly. */
  onEnvironmentRemoved?: (environmentId: string) => void;
}

export class PeerEnvironmentService {
  private file: PeerEnvironmentFile = emptyPeerEnvironmentFile();
  private readonly live = new Map<string, Live>();
  private loadError: string | null = null;
  private lastCheckAt: number | null = null;
  private operation: Promise<unknown> = Promise.resolve();
  private started = false;
  private stopped = false;
  private suspended = false;

  readonly delegations: DelegationService | null;

  private readonly insights: PeerInsights;
  private readonly watcher: PeerNetworkWatcher;

  constructor(private readonly deps: PeerEnvironmentServiceDeps) {
    this.watcher = new PeerNetworkWatcher({
      interfaces: deps.interfaces,
      now: deps.now,
      onEvent: (reason) => this.recheckAll(reason),
      shouldRun: () => this.started && !this.stopped && !this.suspended && this.hasActiveWatchTargets(),
    });
    this.insights = createServiceInsights({
      file: () => this.file,
      ...(deps.localProjectNames ? { localProjectNames: deps.localProjectNames } : {}),
      liveValues: () => this.live.values(),
      call: (id, input) => this.callEnvironment(id, input),
      ...(deps.localResources ? { localResources: deps.localResources } : {}),
      ...(deps.localUsage ? { localUsage: deps.localUsage } : {}),
      delegations: () => this.delegations?.list() ?? [],
      remoteThreads: (environmentId) => this.listRemoteThreadsReadOnly(environmentId),
    });
    this.delegations = createServiceDelegations({
      ...(deps.delegationsPath ? { delegationsPath: deps.delegationsPath } : {}),
      ...(deps.delegationPollMs ? { delegationPollMs: deps.delegationPollMs } : {}),
      now: deps.now,
      logger: deps.logger,
      onChanged: () => this.emit(),
      getLive: (id) => this.live.get(id),
      linksEnabled: () => this.file.linksEnabled,
      call: (id, input) => this.callEnvironment(id, input),
    });
  }

  private newId(): string {
    return (this.deps.newId ?? randomUUID)();
  }

  private serialize<T>(run: () => Promise<T>): Promise<T> {
    const next = this.operation.then(run, run);
    this.operation = next.catch(() => undefined);
    return next;
  }

  /** Loads saved environments and connects each over its first answering route. */
  async initialize(): Promise<void> {
    const loaded = await this.deps.store.load();
    this.loadError = loaded.error;
    this.file = loaded.file;
    for (const stored of this.file.environments) {
      try {
        const token = await this.deps.store.encryption.decrypt(stored.sealedToken);
        this.attach(stored, token);
      } catch {
        this.loadError = "A saved environment's credential could not be opened. Pair it again.";
      }
    }
    this.emit();
    await this.delegations?.initialize();
    await Promise.all([...this.live.values()].map((live) => live.manager.connect().then(() => this.afterManagerChange(live))));
    this.lastCheckAt = this.deps.now();
    this.syncWatcher();
    this.emit();
  }

  private attach(stored: StoredEnvironment, token: string): Live {
    const live = createLiveEnvironment(stored, token, {
      ...(this.deps.probe ? { probe: this.deps.probe } : {}),
      now: this.deps.now,
      ...(this.deps.probeTimeoutMs !== undefined ? { probeTimeoutMs: this.deps.probeTimeoutMs } : {}),
      newId: () => this.newId(),
      onRoutesUpdated: (entry, routes) => {
        entry.stored = { ...entry.stored, routes };
        this.file = { ...this.file, environments: this.file.environments.map((item) => (item.id === entry.stored.id ? entry.stored : item)) };
        void this.deps.store.save(this.file).catch((error: unknown) => this.deps.logger.warn("[peer-environments] save failed", error));
      },
      onExpiryAdopted: () => {
        void this.persist().catch((error: unknown) => this.deps.logger.warn("[peer-environments] save failed", error));
      },
      onChanged: () => this.emit(),
    });
    this.live.set(stored.id, live);
    return live;
  }

  private afterManagerChange(live: Live): void {
    if (syncAfterManagerChange(live, this.deps.now())) {
      this.syncWatcher();
      void this.persist().catch((error: unknown) => this.deps.logger.warn("[peer-environments] save failed", error));
    }
  }

  private hasActiveWatchTargets(): boolean {
    return hasActiveWatchTargets(this.live.values(), this.file.linksEnabled, this.deps.now());
  }

  private syncWatcher(): void {
    this.watcher.sync();
  }

  isWatching(): boolean {
    return this.watcher.isRunning();
  }

  /** Pauses or resumes route watching around system sleep. */
  setSuspended(suspended: boolean): void {
    if (this.suspended === suspended) return;
    this.suspended = suspended;
    this.syncWatcher();
  }

  /** Starts the network-change poll and the once-a-minute re-check when watchable peers exist. Call `stop()` on quit. */
  start(): void {
    if (this.stopped) return;
    this.started = true;
    this.syncWatcher();
  }

  stop(): void {
    this.stopped = true;
    this.started = false;
    this.delegations?.stop();
    this.watcher.stop();
  }

  /** Returning to the app after sleep or focus: re-check earlier routes. */
  noteResume(): Promise<void> {
    this.syncWatcher();
    if (!this.hasActiveWatchTargets()) return Promise.resolve();
    return this.watcher.noteResume();
  }

  async recheckAll(reason: RouteRecheckReason): Promise<void> {
    this.syncWatcher();
    if (!this.hasActiveWatchTargets()) return;
    if (!mayRecheckRoutes(reason, this.deps.now(), this.lastCheckAt)) return;
    this.lastCheckAt = this.deps.now();
    this.deps.logger.info(`[peer-environments] route re-check (${reason})`);
    await Promise.all(
      [...this.live.values()].map(async (live) => {
        try {
          await live.manager.recheck(reason);
          this.afterManagerChange(live);
        } catch (error) {
          this.deps.logger.warn("[peer-environments] re-check failed", error);
        }
      }),
    );
    this.syncWatcher();
    this.emit();
  }

  getState(): PeerEnvironmentsState {
    return buildPeerState([...this.live.values()], this.file, this.deps.now(), this.lastCheckAt);
  }

  private emit(): void {
    this.deps.onChanged(this.getState());
  }

  private async persist(): Promise<void> {
    this.file = { ...this.file, environments: [...this.live.values()].map((live) => live.stored) };
    await this.deps.store.save(this.file);
  }

  /** Validates and runs one Settings action. Errors are plain English for the page. */
  act(raw: unknown): Promise<PeerEnvironmentsState> {
    return this.serialize(async () => {
      const parsed = peerEnvironmentsActionSchema.safeParse(raw);
      if (!parsed.success) throw new Error("That change is not valid.");
      await dispatchPeerEnvironmentAction(parsed.data, {
        file: () => this.file,
        now: this.deps.now,
        newId: () => this.newId(),
        request: () => this.deps.request ?? pinnedJsonRequest,
        requireLive: (id) => this.requireLive(id),
        removeLive: (id) => { this.live.delete(id); },
        addEnvironment: (action) => this.add(action),
        patchEnvironment: (id, patch) => this.patchEnvironment(id, patch),
        patchFile: (patch) => this.patchFile(patch),
        persist: () => this.persist(),
        afterManagerChange: (live) => this.afterManagerChange(live),
        setLastCheckAt: (at) => { this.lastCheckAt = at; },
        syncWatcher: () => this.syncWatcher(),
        ...(this.deps.onEnvironmentRemoved ? { onEnvironmentRemoved: this.deps.onEnvironmentRemoved } : {}),
        insights: this.insights,
        delegations: this.delegations,
      });
      this.emit();
      return this.getState();
    });
  }

  private async patchEnvironment(environmentId: string, patch: Partial<StoredEnvironment>): Promise<void> {
    const live = this.requireLive(environmentId);
    live.stored = { ...live.stored, ...patch };
    await this.persist();
  }

  private async patchFile(patch: Partial<PeerEnvironmentFile>): Promise<void> {
    this.file = { ...this.file, ...patch };
    await this.persist();
  }

  private requireLive(environmentId: string): Live {
    const live = this.live.get(environmentId);
    if (!live) throw new Error("That environment is no longer saved.");
    return live;
  }

  private async add(action: Extract<PeerEnvironmentsAction, { type: "add" }>): Promise<void> {
    const paired = await pairWithHost(action, {
      savedCount: this.file.environments.length,
      linksEnabled: this.file.linksEnabled,
      machineName: this.deps.machineName(),
      request: this.deps.request ?? pinnedJsonRequest,
    });
    const existing = [...this.live.values()].find((entry) => entry.stored.fingerprint === paired.fingerprint);
    const result = await buildPairedEnvironmentUpdate(action, paired, {
      existing,
      encryption: this.deps.store.encryption,
      newId: () => this.newId(),
      now: this.deps.now(),
    });
    const live = result.kind === "updated" ? result.live : this.attach(result.stored, paired.token);
    await live.manager.connect();
    if (result.kind === "created" && live.hostName && !action.name) live.stored = { ...live.stored, name: live.hostName };
    this.afterManagerChange(live);
    if (result.kind === "created") this.file = { ...this.file, environments: [...this.file.environments, live.stored] };
    await this.persist();
    this.lastCheckAt = this.deps.now();
    this.syncWatcher();
  }

  /**
   * One authenticated JSON request to a saved environment over the route in use. Refused when the
   * environment is not connected, or its link is revoked or expired: nothing is sent then.
   */
  async callEnvironment(
    environmentId: string,
    input: { method: "GET" | "POST"; path: string; body?: unknown; timeoutMs?: number },
  ): Promise<PinnedResponse> {
    const live = this.live.get(environmentId);
    if (!live) return { ok: false, error: "That environment is no longer saved." };
    const response = await callThroughRoute(live, live.token, this.deps.now(), this.deps.request ?? pinnedJsonRequest, input);
    if (response.ok && adoptObservedLinkExpiry(live, response.sessionExpiresAt, this.deps.now())) {
      void this.persist().then(() => this.emit()).catch((error: unknown) => this.deps.logger.warn("[peer-environments] save failed", error));
    }
    return response;
  }

  /** Bounded, sanitized read-only thread listing without mounting a write session (Wave 2C). */
  listRemoteThreadsReadOnly(environmentId: string): Promise<RemoteThreadsReadOnlyResult> {
    return listPeerRemoteThreadsReadOnly(environmentId, {
      now: this.deps.now,
      getLive: (id) => this.live.get(id),
      call: (id, input) => this.callEnvironment(id, input),
    });
  }

  /** Requests a 3-minute, single-use transitive pairing code through an active `full`-access peer. */
  brokerTransitivePairing(raw: unknown): Promise<ClientTransitivePairingResult> {
    return requestTransitivePairingCode(raw, {
      linksEnabled: () => this.file.linksEnabled,
      now: this.deps.now,
      getLive: (id) => this.live.get(id),
      call: (id, input) => this.callEnvironment(id, input),
    });
  }

  /** Non-secret outgoing peer link summaries for `GET /api/v1/peer/links`. */
  outgoingLinkSummaries(): PeerOutgoingLinkSummary[] {
    return buildOutgoingLinkSummaries(this.live.values(), this.deps.now());
  }

  /** Read-only questions from Settings and the composer (placement, usage, routed pull requests, delegations). */
  query(raw: unknown): Promise<PeerEnvironmentsQueryResult> {
    return this.insights.query(raw);
  }

  /** The Labs switch for environment links on this machine. */
  linksEnabled(): boolean {
    return this.file.linksEnabled;
  }

  /** Resolves the active pinned route and credential for a connected peer environment. */
  resolveActiveRouteTarget(environmentId: string) {
    const live = this.live.get(environmentId);
    return live ? resolveActivePeerRouteTarget(live, live.token, this.deps.now()) : null;
  }
}
