/**
 * Cross-window cockpit of terminal and agent session status (specs/herd.md, "Cockpit"; row 2490).
 * Each window publishes the terminals it has open, with the status its Local Host reads from the
 * shell/agent status protocol. A cockpit dialog asks every window over a BroadcastChannel, merges
 * the snapshots and can ask the owning window to focus one session. No terminal data leaves the
 * machine and nothing is read from a pane's output here.
 */
import type { OrvletPaneView } from "@orvlet/services";

export type CockpitStatus = "idle" | "running" | "waiting" | "finished" | "failed" | "unknown";

export interface CockpitSession {
  /** The renderer window that owns the terminal tab. */
  windowId: string;
  sessionId: string;
  terminalId: string;
  workspaceKey: string;
  label: string;
  cwd: string;
  agent: string | null;
  status: CockpitStatus;
  /** The last status report's message, when there is one. */
  message?: string;
}

export function cockpitStatusOf(status: OrvletPaneView["status"] | null | undefined): CockpitStatus {
  switch (status) {
    case "working":
      return "running";
    case "blocked":
      return "waiting";
    case "done":
      return "finished";
    case "failed":
      return "failed";
    case "idle":
      return "idle";
    default:
      return "unknown";
  }
}

export function cockpitStatusLabel(status: CockpitStatus): string {
  switch (status) {
    case "idle":
      return "Idle";
    case "running":
      return "Running";
    case "waiting":
      return "Waiting for input";
    case "finished":
      return "Finished";
    case "failed":
      return "Failed";
    default:
      return "Unknown";
  }
}

const CHANNEL_NAME = "orvlet-terminal-cockpit-v1";
export const COCKPIT_WINDOW_ID =
  typeof globalThis.crypto?.randomUUID === "function"
    ? `win-${globalThis.crypto.randomUUID()}`
    : `win-${Math.random().toString(36).slice(2)}`;

type Provider = () => CockpitSession[];
type FocusHandler = (windowId: string, terminalId: string) => boolean;

const providers = new Set<Provider>();
const focusHandlers = new Set<FocusHandler>();
let channel: BroadcastChannel | null = null;
const snapshots = new Map<string, CockpitSession[]>();

type CockpitMessage =
  | { type: "request"; requestId: string }
  | { type: "snapshot"; requestId: string; windowId: string; sessions: CockpitSession[] }
  | { type: "focus"; windowId: string; terminalId: string };

function ensureChannel(): BroadcastChannel | null {
  if (channel) return channel;
  if (typeof BroadcastChannel !== "function") return null;
  channel = new BroadcastChannel(CHANNEL_NAME);
  channel.onmessage = (event: MessageEvent<CockpitMessage>) => {
    const message = event.data;
    if (!message || typeof message !== "object") return;
    if (message.type === "request") {
      channel?.postMessage({
        type: "snapshot",
        requestId: message.requestId,
        windowId: COCKPIT_WINDOW_ID,
        sessions: localSessions(),
      } satisfies CockpitMessage);
      return;
    }
    if (message.type === "snapshot") {
      snapshots.set(message.windowId, message.sessions);
      return;
    }
    if (message.type === "focus") {
      if (message.windowId !== COCKPIT_WINDOW_ID) return;
      for (const handler of focusHandlers) if (handler(message.windowId, message.terminalId)) return;
    }
  };
  return channel;
}

function localSessions(): CockpitSession[] {
  return [...providers].flatMap((provider) => provider().map((session) => ({ ...session, windowId: COCKPIT_WINDOW_ID })));
}

export function registerCockpitProvider(provider: Provider): () => void {
  ensureChannel();
  providers.add(provider);
  snapshots.set(COCKPIT_WINDOW_ID, provider());
  return () => {
    providers.delete(provider);
    snapshots.set(COCKPIT_WINDOW_ID, localSessions());
  };
}

export function registerCockpitFocusHandler(handler: FocusHandler): () => void {
  ensureChannel();
  focusHandlers.add(handler);
  return () => {
    focusHandlers.delete(handler);
  };
}

function sortSessions(sessions: readonly CockpitSession[]): CockpitSession[] {
  const rank: Record<CockpitStatus, number> = {
    waiting: 0,
    running: 1,
    finished: 2,
    failed: 3,
    idle: 4,
    unknown: 5,
  };
  return [...sessions].sort(
    (left, right) =>
      rank[left.status] - rank[right.status] ||
      left.workspaceKey.localeCompare(right.workspaceKey) ||
      left.label.localeCompare(right.label) ||
      left.sessionId.localeCompare(right.sessionId),
  );
}

/** Every open terminal of every window, refreshed from the peers' replies. */
export async function collectCockpitSessions(timeoutMs = 350): Promise<CockpitSession[]> {
  const bus = ensureChannel();
  const requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  snapshots.set(COCKPIT_WINDOW_ID, localSessions());
  bus?.postMessage({ type: "request", requestId } satisfies CockpitMessage);
  if (bus) {
    await new Promise<void>((resolve) => {
      setTimeout(resolve, timeoutMs);
    });
  }
  return sortSessions([...snapshots.values()].flat());
}

/** Ask the owning window to show one session. Returns true when this window answered. */
export function focusCockpitSession(session: Pick<CockpitSession, "windowId" | "terminalId">): boolean {
  ensureChannel();
  if (session.windowId === COCKPIT_WINDOW_ID) {
    for (const handler of focusHandlers) {
      if (handler(session.windowId, session.terminalId)) return true;
    }
  }
  channel?.postMessage({ type: "focus", windowId: session.windowId, terminalId: session.terminalId } satisfies CockpitMessage);
  return false;
}
