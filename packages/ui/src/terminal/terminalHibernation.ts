// Hibernated agent panes of one workspace (specs/terminal-agent-hibernation.md, row 2389). The Local
// Host captures the resumable session and stops the process; this renderer store keeps the record
// between the close and the wake, and the Tabs dialog wakes it through a prepared agent launch.
import { useSyncExternalStore } from "react";
import type { HibernatedAgentPane } from "@orvlet/shared";

const KEY_PREFIX = "orvlet-terminal-hibernated:";
const records = new Map<string, HibernatedAgentPane[]>();
const listeners = new Set<() => void>();
let version = 0;

function key(workspaceKey: string): string {
  return `${KEY_PREFIX}${workspaceKey}`;
}

function read(workspaceKey: string): HibernatedAgentPane[] {
  const cached = records.get(workspaceKey);
  if (cached) return cached;
  let list: HibernatedAgentPane[] = [];
  try {
    const raw = globalThis.localStorage?.getItem(key(workspaceKey));
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (Array.isArray(parsed)) {
      list = parsed
        .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
        .filter(
          (item) =>
            typeof item.id === "string" &&
            typeof item.agentId === "string" &&
            typeof item.cwd === "string" &&
            typeof item.sessionId === "string" &&
            typeof item.scrollback === "string",
        )
        .map((item) => ({
          id: item.id as string,
          workspaceKey,
          cwd: item.cwd as string,
          agentId: item.agentId as string,
          label: typeof item.label === "string" ? item.label : (item.agentId as string),
          sessionId: item.sessionId as string,
          scrollback: item.scrollback as string,
          hibernatedAt: typeof item.hibernatedAt === "number" ? item.hibernatedAt : 0,
        }));
    }
  } catch {
    list = [];
  }
  records.set(workspaceKey, list);
  return list;
}

function write(workspaceKey: string, list: HibernatedAgentPane[]): void {
  records.set(workspaceKey, list);
  try {
    globalThis.localStorage?.setItem(key(workspaceKey), JSON.stringify(list));
  } catch {
    // The in-memory list still works for this run.
  }
  version += 1;
  for (const listener of listeners) listener();
}

export function saveHibernatedAgent(workspaceKey: string, pane: HibernatedAgentPane): void {
  write(workspaceKey, [pane, ...read(workspaceKey).filter((candidate) => candidate.id !== pane.id)]);
}

export function listHibernatedAgents(workspaceKey: string): HibernatedAgentPane[] {
  void version;
  return read(workspaceKey);
}

export function removeHibernatedAgent(workspaceKey: string, id: string): void {
  write(
    workspaceKey,
    read(workspaceKey).filter((pane) => pane.id !== id),
  );
}

export function useHibernatedAgents(workspaceKey: string): HibernatedAgentPane[] {
  const currentVersion = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    () => version,
    () => version,
  );
  void currentVersion;
  return read(workspaceKey);
}
