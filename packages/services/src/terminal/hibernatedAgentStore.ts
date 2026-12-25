// Hibernated agent panes kept by the window's Local Host (specs/terminal-agent-hibernation.md, row
// 2389). The UI's Tabs dialog and the Herd CLI both need to wake a pane; the Host is the one place
// both can reach, so it keeps the records even when the renderer that hibernated it is gone.
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { HibernatedAgentPane } from "@orvlet/shared";

export const HIBERNATED_AGENT_MAX_RECORDS = 32;

interface StoredFile {
  v: 1;
  panes: HibernatedAgentPane[];
}

function isPane(value: unknown): value is HibernatedAgentPane {
  if (typeof value !== "object" || value === null) return false;
  const pane = value as Record<string, unknown>;
  return (
    typeof pane.id === "string" &&
    pane.id.length > 0 &&
    typeof pane.workspaceKey === "string" &&
    typeof pane.cwd === "string" &&
    typeof pane.agentId === "string" &&
    typeof pane.label === "string" &&
    typeof pane.sessionId === "string" &&
    typeof pane.scrollback === "string" &&
    typeof pane.hibernatedAt === "number"
  );
}

export interface HibernatedAgentStore {
  list(): Promise<HibernatedAgentPane[]>;
  save(pane: HibernatedAgentPane): Promise<void>;
  /** Removes and returns the record; undefined when another surface already woke it. */
  take(id: string): Promise<HibernatedAgentPane | undefined>;
  remove(id: string): Promise<void>;
}

/** A small, atomic, ordered file of hibernation records; no transcript beyond the saved scrollback. */
export function createHibernatedAgentStore(options: {
  filePath: string;
  onError?: (message: string) => void;
}): HibernatedAgentStore {
  let panes: HibernatedAgentPane[] | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch((error: unknown) =>
      options.onError?.(error instanceof Error ? error.message : String(error)),
    );
    return next;
  };

  async function load(): Promise<HibernatedAgentPane[]> {
    if (panes) return panes;
    try {
      const parsed = JSON.parse(await readFile(options.filePath, "utf8")) as unknown;
      const records =
        typeof parsed === "object" && parsed !== null && Array.isArray((parsed as StoredFile).panes)
          ? (parsed as StoredFile).panes.filter(isPane)
          : [];
      panes = records.slice(0, HIBERNATED_AGENT_MAX_RECORDS);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        options.onError?.("The hibernated agent file could not be read; it was reset.");
      }
      panes = [];
    }
    return panes;
  }

  async function persist(next: HibernatedAgentPane[]): Promise<void> {
    panes = next.slice(0, HIBERNATED_AGENT_MAX_RECORDS);
    await mkdir(dirname(options.filePath), { recursive: true });
    const temporary = `${options.filePath}.${process.pid}.tmp`;
    await writeFile(temporary, `${JSON.stringify({ v: 1, panes } satisfies StoredFile)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(temporary, options.filePath);
    await chmod(options.filePath, 0o600).catch(() => undefined);
  }

  return {
    list: () => serial(load),
    save: (pane) =>
      serial(async () => {
        const current = await load();
        await persist([pane, ...current.filter((candidate) => candidate.id !== pane.id)]);
      }),
    take: (id) =>
      serial(async () => {
        const current = await load();
        const found = current.find((candidate) => candidate.id === id);
        if (!found) return undefined;
        await persist(current.filter((candidate) => candidate.id !== id));
        return found;
      }),
    remove: (id) =>
      serial(async () => {
        const current = await load();
        if (!current.some((candidate) => candidate.id === id)) return;
        await persist(current.filter((candidate) => candidate.id !== id));
      }),
  };
}
