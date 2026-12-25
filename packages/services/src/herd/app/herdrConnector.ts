// Live view of one herdr session and actions on its panes (specs/herdr-integration.md, "Live state").
// A snapshot connection lists workspaces, tabs, panes and agents; a subscription connection follows
// pane changes and per-pane status. A lost subscription (events_lost or a closed socket) takes a new
// snapshot and subscribes again with bounded backoff, then stops until reconnect() is called.
import { HERDR_MAX_SEND_TEXT, HERDR_PANE_READ_MAX_LINES } from "@orvlet/shared/herdr-protocol";
import {
  applyHerdrStatusChange,
  buildHerdrPaneViews,
  sanitizePaneText,
  type HerdPaneView,
} from "../domain/herdView.js";
import type { HerdrConnection, HerdrPorts } from "./ports.js";

export type HerdrWatchState =
  | { status: "connecting" }
  | { status: "live"; panes: HerdPaneView[] }
  | { status: "disconnected"; reason: string; panes: HerdPaneView[] };

const RECONNECT_BACKOFF_MS = [1_000, 2_000, 4_000] as const;
const PANE_CHANGE_EVENTS = ["pane.created", "pane.closed", "pane.updated", "pane.agent_detected"] as const;
const MAX_WAIT_MS = 10 * 60_000;

export async function readHerdrSnapshot(
  connection: HerdrConnection,
  session: { session: string; socketPath: string },
): Promise<HerdPaneView[]> {
  const [workspaces, tabs, panes, agents] = await Promise.all([
    connection.request("workspace.list"),
    connection.request("tab.list"),
    connection.request("pane.list"),
    connection.request("agent.list"),
  ]);
  return buildHerdrPaneViews({
    ...session,
    workspaces: workspaces.workspaces,
    tabs: tabs.tabs,
    panes: panes.panes,
    agents: agents.agents,
  });
}

export class HerdrConnector {
  private watchers = new Set<(state: HerdrWatchState) => void>();
  private subscription: HerdrConnection | null = null;
  private state: HerdrWatchState = { status: "connecting" };
  private attempt = 0;
  private generation = 0;
  private retryTimer: { cancel(): void } | null = null;

  constructor(
    private readonly ports: HerdrPorts,
    private readonly session: { session: string; socketPath: string },
  ) {}

  /** Starts following the session while at least one watcher exists; returns the disposer. */
  watch(listener: (state: HerdrWatchState) => void): () => void {
    this.watchers.add(listener);
    listener(this.state);
    if (this.watchers.size === 1) void this.follow();
    return () => {
      this.watchers.delete(listener);
      if (this.watchers.size === 0) this.stop();
    };
  }

  /** A user-requested reconnect after the backoff gave up. */
  reconnect(): void {
    this.attempt = 0;
    if (this.watchers.size > 0) void this.follow();
  }

  private emit(state: HerdrWatchState) {
    this.state = state;
    for (const listener of this.watchers) listener(state);
  }

  private stop() {
    this.generation += 1;
    this.retryTimer?.cancel();
    this.retryTimer = null;
    this.subscription?.close();
    this.subscription = null;
  }

  private async follow(): Promise<void> {
    this.stop();
    const generation = this.generation;
    const stale = () => generation !== this.generation;
    try {
      if (this.ports.isEnabled && !(await this.ports.isEnabled())) {
        this.emit({ status: "disconnected", reason: "The herdr integration is off.", panes: [] });
        return;
      }
      const check = await this.ports.checkSocket(this.session.socketPath);
      if (!check.ok) throw new Error(`herdr socket unavailable (${check.reason}).`);
      const snapshotConnection = await this.ports.connect(this.session.socketPath);
      let panes: HerdPaneView[];
      try {
        panes = await readHerdrSnapshot(snapshotConnection, this.session);
      } finally {
        snapshotConnection.close();
      }
      if (stale()) return;
      const subscription = await this.ports.connect(this.session.socketPath);
      if (stale()) {
        subscription.close();
        return;
      }
      this.subscription = subscription;
      let resubscribing = false;
      subscription.onEvent((event) => {
        if (stale()) return;
        if (event.event === "pane.agent_status_changed" && event.data.pane_id && event.data.agent_status) {
          panes = applyHerdrStatusChange(panes, { paneId: event.data.pane_id, status: event.data.agent_status });
          this.emit({ status: "live", panes });
        } else if ((PANE_CHANGE_EVENTS as readonly string[]).includes(event.event) && !resubscribing) {
          // Status subscriptions are per pane: a new snapshot subscribes the new set.
          resubscribing = true;
          void this.follow();
        }
      });
      subscription.onClose((reason) => {
        if (stale() || resubscribing) return;
        this.retry(reason.code === "events_lost" ? "herdr dropped events" : reason.message, panes);
      });
      await subscription.request("events.subscribe", {
        subscriptions: [
          ...PANE_CHANGE_EVENTS.map((type) => ({ type })),
          ...panes.map((pane) => ({ type: "pane.agent_status_changed", pane_id: pane.paneId })),
        ],
      });
      if (stale()) return;
      this.attempt = 0;
      this.emit({ status: "live", panes });
    } catch (error) {
      if (stale()) return;
      this.retry(error instanceof Error ? error.message : String(error), this.state.status === "connecting" ? [] : this.state.panes);
    }
  }

  private retry(reason: string, panes: HerdPaneView[]) {
    // Retire admission and callbacks before close can deliver another event or rejection.
    this.stop();
    const generation = this.generation;
    const delay = RECONNECT_BACKOFF_MS[this.attempt];
    this.emit({ status: "disconnected", reason, panes });
    if (generation !== this.generation || delay === undefined || this.watchers.size === 0) return;
    this.attempt += 1;
    this.retryTimer = this.ports.setTimeout(() => {
      if (generation === this.generation) void this.follow();
    }, delay);
  }
}

/** One-shot actions on a pane; each opens its own short connection. */
export function createHerdrPaneActions(ports: HerdrPorts) {
  const withConnection = async <T>(socketPath: string, run: (connection: HerdrConnection) => Promise<T>): Promise<T> => {
    if (ports.isEnabled && !(await ports.isEnabled())) throw new Error("The herdr integration is off.");
    const check = await ports.checkSocket(socketPath);
    if (!check.ok) throw new Error(`herdr socket unavailable (${check.reason}).`);
    const connection = await ports.connect(socketPath);
    try {
      return await run(connection);
    } finally {
      connection.close();
    }
  };
  const boundedText = (text: string) => {
    const clean = sanitizePaneText(text);
    if (clean.length === 0) throw new Error("There is no text to send.");
    if (clean.length > HERDR_MAX_SEND_TEXT) throw new Error(`Text longer than ${HERDR_MAX_SEND_TEXT} characters is not sent.`);
    return clean;
  };
  return {
    async readPane(socketPath: string, paneId: string, lines = 100): Promise<string> {
      const bounded = Math.max(1, Math.min(HERDR_PANE_READ_MAX_LINES, Math.floor(lines)));
      const result = await withConnection(socketPath, (connection) =>
        connection.request("pane.read", { pane_id: paneId, source: "recent", lines: bounded, strip_ansi: true }),
      );
      return result.read.text;
    },
    async sendText(socketPath: string, paneId: string, text: string): Promise<void> {
      await withConnection(socketPath, (connection) => connection.request("pane.send_text", { pane_id: paneId, text: boundedText(text) }));
    },
    async promptAgent(socketPath: string, paneId: string, text: string): Promise<void> {
      await withConnection(socketPath, (connection) => connection.request("agent.prompt", { target: paneId, text: boundedText(text) }));
    },
    async waitAgent(socketPath: string, paneId: string, timeoutMs: number): Promise<void> {
      const bounded = Math.max(1, Math.min(MAX_WAIT_MS, Math.floor(timeoutMs)));
      await withConnection(socketPath, (connection) =>
        connection.request(
          "agent.wait",
          { target: paneId, until: ["done", "idle", "blocked"], timeout_ms: bounded },
          { timeoutMs: bounded + 5_000 },
        ),
      );
    },
    async focusPane(socketPath: string, paneId: string): Promise<void> {
      await withConnection(socketPath, (connection) => connection.request("pane.focus", { pane_id: paneId }));
    },
  };
}
