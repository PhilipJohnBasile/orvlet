// The Local Host's herd service (specs/herdr-integration.md): lists the user's herdr sessions,
// follows watched ones and acts on their panes. It connects only to sockets discovery found, and only
// while the integration setting is on.
import { Emitter } from "@orvlet/rpc";
import type {
  HerdrSessionChange,
  HerdrSessionInfo,
  HerdrSessionState,
  IHerdPaneService,
  IHerdService,
} from "../contract.js";
import {
  HERD_PANE_ID_ENV,
  HERD_SOCKET_ENV,
  HERDR_ENV_FLAG,
  HERDR_PANE_ID_ENV,
  HERDR_SOCKET_PATH_ENV,
  HERDR_WORKSPACE_ID_ENV,
} from "@orvlet/shared/herd-socket";
import { HERDR_MAX_SEND_TEXT, HERDR_PANE_READ_MAX_LINES } from "@orvlet/shared/herdr-protocol";
import { createHerdIdMap } from "../domain/herdIds.js";
import { sanitizePaneText } from "../domain/herdView.js";
import { createHerdrPaneActions, HerdrConnector } from "./herdrConnector.js";
import { PaneStatusTracker, type OrvletPaneView, type PaneStatusPorts } from "./paneStatusTracker.js";
import type { HerdrPorts, HerdrSocketCandidate, HerdSocketBackend } from "./ports.js";

export interface HerdServiceDeps {
  ports: Omit<HerdrPorts, "listCandidates" | "isEnabled">;
  /** Candidates in herdr's resolution order. */
  listCandidates(): Promise<HerdrSocketCandidate[]>;
  readSettings(): Promise<HerdSettings>;
  /** Starts the Herd socket API for the given backend (adapters/herdSocketServer.ts). */
  startSocketApi?(backend: HerdSocketBackend, options: { herdrReports: boolean }): Promise<RunningSocketApi>;
  /** Orvlet's own panes; absent where the Host has no terminals. */
  panes?: PaneStatusPorts & {
    writeTerminal(terminalId: string, data: string): Promise<void>;
    /** Row 2389: hibernate a pane, list hibernated panes and wake one. */
    hibernate?(terminalId: string): Promise<import("@orvlet/shared").AgentHibernationOutcome>;
    hibernated?(): Promise<import("@orvlet/shared").HibernatedAgentPane[]>;
    wake?(id: string): Promise<import("@orvlet/shared").AgentWakeOutcome>;
  };
}

export interface HerdSettings {
  herdrIntegration?: boolean;
  herdSocketApi?: boolean;
  /** The report-only herdr-compatible socket next to the Herd socket (specs/herd.md). */
  herdSocketHerdrReports?: boolean;
}

export interface RunningSocketApi {
  socketPath: string;
  herdrSocketPath?: string;
  close(): Promise<void>;
}

interface Watched {
  connector: HerdrConnector;
  dispose: () => void;
  state: HerdrSessionState;
}

export class HerdService implements IHerdService, IHerdPaneService {
  readonly #changed = new Emitter<HerdrSessionChange>();
  readonly onDidChangeHerdrSession = this.#changed.event;
  readonly #watched = new Map<string, Watched>();
  readonly #panesChanged = new Emitter<OrvletPaneView[]>();
  readonly onDidChangeOrvletPanes = this.#panesChanged.event;
  readonly #tracker: PaneStatusTracker | null;
  #paneWatchers = 0;
  #stopPanes: (() => void) | null = null;

  constructor(private readonly deps: HerdServiceDeps) {
    this.#tracker = deps.panes ? new PaneStatusTracker(deps.panes) : null;
  }

  async watchOrvletPanes(): Promise<OrvletPaneView[]> {
    if (!this.#tracker) return [];
    this.#paneWatchers += 1;
    this.#stopPanes ??= this.#tracker.watch((panes) => this.#panesChanged.fire(panes));
    return this.#tracker.sample();
  }

  async unwatchOrvletPanes(): Promise<void> {
    this.#paneWatchers = Math.max(0, this.#paneWatchers - 1);
    if (this.#paneWatchers === 0) {
      this.#stopPanes?.();
      this.#stopPanes = null;
    }
  }

  #pane(terminalId: string) {
    const pane = this.deps.panes?.listPanes().find((entry) => entry.terminalId === terminalId);
    if (!pane || !this.deps.panes) throw new Error("That terminal is not open.");
    return { pane, ports: this.deps.panes };
  }

  async readOrvletPane(params: { terminalId: string; lines?: number }): Promise<string> {
    const { pane, ports } = this.#pane(params.terminalId);
    const lines = Math.max(1, Math.min(HERDR_PANE_READ_MAX_LINES, Math.floor(params.lines ?? 100)));
    const visible = ports.visibleLines(pane.raw);
    while (visible.length > 0 && visible.at(-1) === "") visible.pop();
    return visible.slice(-lines).join("\n");
  }

  async sendOrvletPaneText(params: { terminalId: string; text: string }): Promise<void> {
    const { ports } = this.#pane(params.terminalId);
    const text = sanitizePaneText(params.text);
    if (!text) throw new Error("There is no text to send.");
    if (text.length > HERDR_MAX_SEND_TEXT) throw new Error(`Text longer than ${HERDR_MAX_SEND_TEXT} characters is not sent.`);
    // A terminal expects a carriage return for Enter.
    await ports.writeTerminal(params.terminalId, text.replace(/\n/gu, "\r"));
  }

  async acknowledgeOrvletPane(params: { terminalId: string }): Promise<void> {
    this.#tracker?.acknowledge(params.terminalId);
  }

  async listHerdrSessions(): Promise<HerdrSessionInfo[]> {
    const settings = await this.deps.readSettings();
    if (settings.herdrIntegration !== true) return [];
    const candidates = await this.deps.listCandidates();
    return Promise.all(
      candidates.map(async (candidate) => {
        const check = await this.deps.ports.checkSocket(candidate.path);
        return check.ok
          ? { session: candidate.session, socketPath: candidate.path, available: true }
          : { session: candidate.session, socketPath: candidate.path, available: false, reason: check.reason };
      }),
    );
  }

  /** The socket path when it is a discovered candidate and the integration is on; otherwise throws. */
  async #resolve(socketPath: string): Promise<HerdrSocketCandidate> {
    const settings = await this.deps.readSettings();
    if (settings.herdrIntegration !== true) throw new Error("The herdr integration is off.");
    const candidate = (await this.deps.listCandidates()).find((entry) => entry.path === socketPath);
    if (!candidate) throw new Error("That herdr session was not found.");
    return candidate;
  }

  #ports(): HerdrPorts {
    return {
      ...this.deps.ports,
      listCandidates: async () => [],
      isEnabled: async () => (await this.deps.readSettings()).herdrIntegration === true,
    };
  }

  #socketApi: Promise<(RunningSocketApi & { herdrReports: boolean }) | null> = Promise.resolve(null);
  #socketPath: string | null = null;
  #herdrSocketPath: string | null = null;
  readonly #ids = createHerdIdMap();

  /**
   * Variables for a new terminal so a program in it can reach its own pane over the socket API
   * (specs/herd.md): none while the socket API is off.
   */
  paneEnv(pane: { workspaceKey: string; terminalId: string }): Record<string, string> {
    if (!this.#socketPath) return {};
    const paneId = this.#ids.paneId(pane.workspaceKey, pane.terminalId);
    return {
      [HERD_SOCKET_ENV]: this.#socketPath,
      [HERD_PANE_ID_ENV]: paneId,
      // herdr's own variables point herdr's agent integrations at the report-only socket.
      ...(this.#herdrSocketPath
        ? {
            [HERDR_ENV_FLAG]: "1",
            [HERDR_SOCKET_PATH_ENV]: this.#herdrSocketPath,
            [HERDR_PANE_ID_ENV]: paneId,
            [HERDR_WORKSPACE_ID_ENV]: this.#ids.workspaceId(pane.workspaceKey),
          }
        : {}),
    };
  }

  /** Starts or stops the Herd socket API to match its setting (specs/herd.md, "Socket API"). */
  async syncSocketApi(): Promise<string | null> {
    const settings = await this.deps.readSettings();
    const enabled = settings.herdSocketApi === true && this.#tracker !== null;
    const herdrReports = enabled && settings.herdSocketHerdrReports === true;
    const next = this.#socketApi.then(async (running) => {
      if (enabled && running && running.herdrReports === herdrReports) return running;
      await running?.close();
      if (!enabled) return null;
      const started = await this.deps.startSocketApi?.(this.#socketBackend(), { herdrReports });
      return started ? Object.assign(started, { herdrReports }) : null;
    });
    // A failed start or close leaves no socket running and does not block the next attempt.
    this.#socketApi = next.catch(() => null);
    try {
      const running = await next;
      this.#socketPath = running?.socketPath ?? null;
      this.#herdrSocketPath = running?.herdrSocketPath ?? null;
    } catch (error) {
      this.#socketPath = null;
      this.#herdrSocketPath = null;
      throw error;
    }
    return this.#socketPath;
  }

  #socketBackend(): HerdSocketBackend {
    const tracker = this.#tracker!;
    return {
      ids: this.#ids,
      panes: () => tracker.sample(),
      read: (terminalId, lines) => this.readOrvletPane({ terminalId, lines }),
      send: (terminalId, text) => this.sendOrvletPaneText({ terminalId, text }),
      report: (terminalId, report) => tracker.report(terminalId, report),
      release: (terminalId, source) => tracker.release(terminalId, source),
      watch: (listener) => tracker.watch(listener),
      ...(this.deps.panes?.hibernate ? { hibernate: this.deps.panes.hibernate } : {}),
      ...(this.deps.panes?.hibernated ? { hibernated: this.deps.panes.hibernated } : {}),
      ...(this.deps.panes?.wake ? { wake: this.deps.panes.wake } : {}),
    };
  }

  /** Settings changed: turning the integration off ends every watch at once. */
  async settingsChanged(): Promise<void> {
    // The herdr watches follow their own setting even when the socket API fails to start.
    const socket = this.syncSocketApi().then(
      () => undefined,
      (error: unknown) => error,
    );
    if ((await this.deps.readSettings()).herdrIntegration !== true) {
      for (const [socketPath, watched] of this.#watched) {
        watched.dispose();
        this.#changed.fire({ socketPath, state: { status: "off" } });
      }
      this.#watched.clear();
    }
    const failure = await socket;
    if (failure) throw failure;
  }

  async watchHerdrSession(params: { socketPath: string }): Promise<HerdrSessionState> {
    const existing = this.#watched.get(params.socketPath);
    if (existing) return existing.state;
    const candidate = await this.#resolve(params.socketPath);
    const connector = new HerdrConnector(this.#ports(), { session: candidate.session, socketPath: candidate.path });
    const watched: Watched = { connector, dispose: () => undefined, state: { status: "connecting" } };
    this.#watched.set(candidate.path, watched);
    watched.dispose = connector.watch((state) => {
      watched.state = state;
      this.#changed.fire({ socketPath: candidate.path, state });
    });
    return watched.state;
  }

  async unwatchHerdrSession(params: { socketPath: string }): Promise<void> {
    const watched = this.#watched.get(params.socketPath);
    if (!watched) return;
    this.#watched.delete(params.socketPath);
    watched.dispose();
  }

  async reconnectHerdrSession(params: { socketPath: string }): Promise<void> {
    await this.#resolve(params.socketPath);
    this.#watched.get(params.socketPath)?.connector.reconnect();
  }

  async readHerdrPane(params: { socketPath: string; paneId: string; lines?: number }): Promise<string> {
    const candidate = await this.#resolve(params.socketPath);
    return createHerdrPaneActions(this.#ports()).readPane(candidate.path, params.paneId, params.lines ?? 100);
  }

  async sendHerdrPaneText(params: { socketPath: string; paneId: string; text: string }): Promise<void> {
    const candidate = await this.#resolve(params.socketPath);
    await createHerdrPaneActions(this.#ports()).sendText(candidate.path, params.paneId, params.text);
  }

  async promptHerdrAgent(params: { socketPath: string; paneId: string; text: string }): Promise<void> {
    const candidate = await this.#resolve(params.socketPath);
    await createHerdrPaneActions(this.#ports()).promptAgent(candidate.path, params.paneId, params.text);
  }

  async focusHerdrPane(params: { socketPath: string; paneId: string }): Promise<void> {
    const candidate = await this.#resolve(params.socketPath);
    await createHerdrPaneActions(this.#ports()).focusPane(candidate.path, params.paneId);
  }

  /** Host shutdown: stops following every session (no process to wait for). */
  disposeAll(): void {
    for (const watched of this.#watched.values()) watched.dispose();
    this.#watched.clear();
    this.#stopPanes?.();
    this.#stopPanes = null;
    this.#paneWatchers = 0;
  }

  async disposeAllAndWait(): Promise<void> {
    this.disposeAll();
    const running = await this.#socketApi;
    this.#socketApi = Promise.resolve(null);
    this.#socketPath = null;
    this.#herdrSocketPath = null;
    await running?.close();
  }
}
