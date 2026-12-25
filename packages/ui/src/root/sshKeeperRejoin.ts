// Rejoining an SSH workspace's kept-running remote server (specs/ssh-remote-workspaces.md, "Keeping
// tasks running while disconnected"). A pure controller: it decides when to retry, what to tell the
// user and when tasks count as interrupted; the window hook supplies the reconnect, the notices and
// the task marking.

/** Delays before the first attempts after a loss; the last one repeats. */
export const REJOIN_DELAYS_MS = [2_000, 5_000, 10_000, 30_000, 60_000] as const;
/** After this long without success the app stops trying; the manual Reconnect remains. */
export const REJOIN_GIVE_UP_MS = 60 * 60_000;

/** The delay before attempt number `attempt` (0 is the first). */
export function nextRejoinDelayMs(attempt: number): number {
  const index = Math.max(0, Math.min(Math.floor(attempt), REJOIN_DELAYS_MS.length - 1));
  return REJOIN_DELAYS_MS[index]!;
}

/** Failures another attempt cannot fix: the user must act (trust a key, fix a credential). */
export function isPermanentRejoinFailure(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return /host key|fingerprint|authentication|permission denied|passphrase|password|credential|no stored|not trusted|refused the key/u.test(message);
}

export type RejoinNoticeKind = "rejoined" | "gone" | "gave-up" | "stopped";

export interface RejoinNotice {
  kind: RejoinNoticeKind;
  /** The workspaces (keys) the notice is about. */
  workspaceKeys: string[];
  host: string;
  message: string;
  /** Present for `gone`: opens the affected workspace so its tasks can be continued from history. */
  actionLabel?: string;
}

export interface KeeperHints {
  has(hostKey: string): boolean;
  remember(hostKey: string): void;
}

export const KEEPER_HINT_STORAGE_KEY = "orvlet.sshKeeperHosts.v1";
const MAX_HINTS = 200;

/** Which SSH connection groups had a keeper before; kept in browser storage, best effort. */
export function createKeeperHints(storage?: Pick<Storage, "getItem" | "setItem">): KeeperHints {
  const read = (): string[] => {
    try {
      const parsed = JSON.parse(storage?.getItem(KEEPER_HINT_STORAGE_KEY) ?? "[]") as unknown;
      return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === "string") : [];
    } catch {
      return [];
    }
  };
  const memory = new Set<string>(read());
  return {
    has: (hostKey) => memory.has(hostKey),
    remember(hostKey) {
      memory.add(hostKey);
      try {
        storage?.setItem(KEEPER_HINT_STORAGE_KEY, JSON.stringify([...memory].slice(-MAX_HINTS)));
      } catch {
        // Private windows can refuse storage; the hint then lasts for this run.
      }
    },
  };
}

export interface KeeperState {
  resumed: boolean;
  detachedMs?: number;
}

export interface SshKeeperRejoinDeps {
  schedule: (run: () => void, delayMs: number) => () => void;
  now: () => number;
  hints: KeeperHints;
  /** The SSH connection group of a workspace and a label for it; null for a workspace that is not SSH. */
  describeWorkspace: (workspaceKey: string) => { hostKey: string; label: string } | null;
  isConnected: (workspaceKey: string) => boolean;
  /** Reconnects with stored credentials only and never prompts; rejects on failure. */
  reconnect: (workspaceKey: string) => Promise<void>;
  notify: (notice: RejoinNotice) => void;
  /** Tasks that were running count as interrupted (the connection will not come back by itself). */
  markInterrupted: (workspaceKeys: string[], reason: string) => void;
}

interface Outage {
  hostKey: string;
  label: string;
  workspaceKeys: Set<string>;
  startedAt: number;
  attempt: number;
  cancel?: () => void;
}

function formatAway(ms: number | undefined): string {
  if (ms === undefined) return "";
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 90) return `${seconds} seconds`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 90) return `${minutes} minutes`;
  return `${Math.round(minutes / 60)} hours`;
}

export function createSshKeeperRejoinController(deps: SshKeeperRejoinDeps) {
  const outages = new Map<string, Outage>();
  let windowKeeperSeen = false;

  const finish = (outage: Outage): void => {
    outage.cancel?.();
    outages.delete(outage.hostKey);
  };

  const attempt = async (outage: Outage): Promise<void> => {
    outage.cancel = undefined;
    const pending = [...outage.workspaceKeys].filter((key) => !deps.isConnected(key));
    if (pending.length === 0) {
      finish(outage);
      return;
    }
    try {
      // The reconnect of the first workspace connects its whole SSH group.
      await deps.reconnect(pending[0]!);
      finish(outage);
    } catch (error) {
      if (outages.get(outage.hostKey) !== outage) return;
      const elapsed = deps.now() - outage.startedAt;
      if (isPermanentRejoinFailure(error)) {
        finish(outage);
        deps.markInterrupted([...outage.workspaceKeys], "Remote connection is broken");
        deps.notify({
          kind: "stopped",
          workspaceKeys: [...outage.workspaceKeys],
          host: outage.label,
          message: `Could not rejoin ${outage.label} without your input. Press Reconnect to try again; tasks on the host may still be running.`,
        });
        return;
      }
      if (elapsed >= REJOIN_GIVE_UP_MS) {
        finish(outage);
        deps.markInterrupted([...outage.workspaceKeys], "Remote connection is broken");
        deps.notify({
          kind: "gave-up",
          workspaceKeys: [...outage.workspaceKeys],
          host: outage.label,
          message: `${outage.label} is still unreachable. Press Reconnect when it is back; tasks on the host may still be running.`,
        });
        return;
      }
      outage.attempt += 1;
      outage.cancel = deps.schedule(() => void attempt(outage), nextRejoinDelayMs(outage.attempt));
    }
  };

  return {
    /** The host reported keeper state for a connection that reconnected these workspaces. */
    noteKeeperState(workspaceKeys: readonly string[], keeper: KeeperState): void {
      windowKeeperSeen = true;
      const groups = new Map<string, { label: string; keys: string[] }>();
      for (const key of workspaceKeys) {
        const described = deps.describeWorkspace(key);
        if (!described) continue;
        const group = groups.get(described.hostKey) ?? { label: described.label, keys: [] };
        group.keys.push(key);
        groups.set(described.hostKey, group);
      }
      for (const [hostKey, group] of groups) {
        const hadKeeper = deps.hints.has(hostKey);
        deps.hints.remember(hostKey);
        if (keeper.resumed) {
          const away = formatAway(keeper.detachedMs);
          deps.notify({
            kind: "rejoined",
            workspaceKeys: group.keys,
            host: group.label,
            message: `Rejoined ${group.label}; your tasks kept running${away ? ` while you were away for ${away}` : ""}.`,
          });
        } else if (hadKeeper) {
          deps.markInterrupted(group.keys, "The remote process ended while the app was disconnected");
          deps.notify({
            kind: "gone",
            workspaceKeys: group.keys,
            host: group.label,
            message: `The remote process on ${group.label} ended while you were away. Open the task to continue from its history.`,
            actionLabel: "Open tasks",
          });
        }
      }
    },

    /** Any connection of this window reported a keeper (also one made from the connection dialog). */
    noteWindowKeeperSeen(): void {
      windowKeeperSeen = true;
    },

    /**
     * A session closed unexpectedly. Returns the workspaces whose recovery the controller takes over
     * (the caller must leave their tasks alone and not mark them failed); the others are the caller's.
     */
    handleSessionClosed(workspaceKeys: readonly string[]): string[] {
      const owned: string[] = [];
      for (const key of workspaceKeys) {
        const described = deps.describeWorkspace(key);
        if (!described) continue;
        if (!windowKeeperSeen && !deps.hints.has(described.hostKey)) continue;
        owned.push(key);
        const existing = outages.get(described.hostKey);
        if (existing) {
          existing.workspaceKeys.add(key);
          continue;
        }
        const outage: Outage = {
          hostKey: described.hostKey,
          label: described.label,
          workspaceKeys: new Set([key]),
          startedAt: deps.now(),
          attempt: 0,
        };
        outages.set(described.hostKey, outage);
        outage.cancel = deps.schedule(() => void attempt(outage), nextRejoinDelayMs(0));
      }
      return owned;
    },

    /** The user closed or reconnected these workspaces themselves. */
    cancel(workspaceKeys: readonly string[]): void {
      for (const outage of outages.values()) {
        for (const key of workspaceKeys) outage.workspaceKeys.delete(key);
        if (outage.workspaceKeys.size === 0) finish(outage);
      }
    },

    isRejoining(workspaceKey: string): boolean {
      return [...outages.values()].some((outage) => outage.workspaceKeys.has(workspaceKey));
    },

    dispose(): void {
      for (const outage of outages.values()) finish(outage);
    },
  };
}

export type SshKeeperRejoinController = ReturnType<typeof createSshKeeperRejoinController>;
