// Restore records of persistent coding-agent panes (specs/agent-pane-restart-restore.md). The window's
// Local Host owns them: started and ended by the terminal service, refreshed periodically and when
// Main says the system is ending, offered at the next launch when their terminal host session is
// gone. Nothing is restarted here; the renderer opens the panes the user chose to restore.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  AGENT_PANE_RESTORE_MAX_RECORDS,
  AGENT_PANE_RESTORE_SCROLLBACK_CHARS,
  AGENT_SESSION_ID,
  agentPaneRestoreFileSchema,
  agentResumeArgs,
  type AgentPaneRestoreOffer,
  type AgentPaneRestoreRecord,
} from "@orvlet/shared/agent-pane-restore";

export const AGENT_PANE_RESTORE_INTERVAL_MS = 30_000;

/** Claude Code keeps a folder's sessions under ~/.claude/projects/<folder with / and . as ->. */
export function claudeProjectDirName(cwd: string): string {
  return cwd.replace(/[/.]/gu, "-");
}

async function newestFile(dir: string, accept: (name: string) => boolean, since: number) {
  let best: { path: string; name: string; mtimeMs: number } | undefined;
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return undefined;
  }
  for (const name of names) {
    if (!accept(name)) continue;
    const path = join(dir, name);
    const info = await stat(path).catch(() => undefined);
    if (!info?.isFile() || info.mtimeMs < since) continue;
    if (!best || info.mtimeMs > best.mtimeMs) best = { path, name, mtimeMs: info.mtimeMs };
  }
  return best;
}

async function firstLine(path: string): Promise<string> {
  const text = await readFile(path, "utf8").catch(() => "");
  return text.slice(0, 64 * 1024).split("\n", 1)[0] ?? "";
}

/**
 * The agent's own session for this folder, from its local files: the newest session changed after
 * the pane started. Undefined when the agent has no adapter or nothing matches.
 */
export async function findAgentSessionId(input: { agentId: string; cwd: string; startedAt: number; home?: string }): Promise<string | undefined> {
  const home = input.home ?? homedir();
  const since = input.startedAt - 2_000;
  if (input.agentId === "claude-code") {
    const file = await newestFile(join(home, ".claude", "projects", claudeProjectDirName(input.cwd)), (name) => name.endsWith(".jsonl"), since);
    const id = file?.name.slice(0, -".jsonl".length);
    return id && AGENT_SESSION_ID.test(id) ? id : undefined;
  }
  if (input.agentId === "codex") {
    // ~/.codex/sessions/YYYY/MM/DD/rollout-…jsonl; only the days since the pane started are read.
    const root = join(home, ".codex", "sessions");
    let best: { id: string; mtimeMs: number } | undefined;
    for (let day = new Date(since); day.getTime() <= Date.now() + 86_400_000; day = new Date(day.getTime() + 86_400_000)) {
      const dir = join(root, String(day.getFullYear()), String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
      let names: string[];
      try {
        names = await readdir(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!name.startsWith("rollout-") || !name.endsWith(".jsonl")) continue;
        const path = join(dir, name);
        const info = await stat(path).catch(() => undefined);
        if (!info?.isFile() || info.mtimeMs < since || (best && info.mtimeMs <= best.mtimeMs)) continue;
        try {
          const meta = JSON.parse(await firstLine(path)) as { type?: string; payload?: { id?: unknown; cwd?: unknown } };
          const id = typeof meta.payload?.id === "string" ? meta.payload.id : undefined;
          if (meta.type === "session_meta" && meta.payload?.cwd === input.cwd && id && AGENT_SESSION_ID.test(id)) best = { id, mtimeMs: info.mtimeMs };
        } catch {
          // Not a session file this version understands.
        }
      }
    }
    return best?.id;
  }
  return undefined;
}

export interface AgentPaneRestoreStoreOptions {
  filePath: string;
  /** Current scrollback of a hosted pane, by its terminal host session id. */
  readScrollback(hostSessionId: string): string | undefined;
  /** Session ids the terminal host runs now; null when no terminal host runs. Never starts one. */
  liveHostSessions(): Promise<ReadonlySet<string> | null>;
  findSessionId?: typeof findAgentSessionId;
  now?: () => number;
  setInterval?: (callback: () => void, ms: number) => { cancel(): void };
  onError?: (message: string) => void;
}

export interface AgentPaneRestoreStore {
  started(record: Omit<AgentPaneRestoreRecord, "reason" | "savedAt" | "sessionId" | "scrollback">): void;
  ended(hostSessionId: string): void;
  /** Refreshes scrollback and session ids of the running panes and writes the file. */
  save(reason: "periodic" | "shutdown" | "quit"): Promise<void>;
  offers(workspaceKey: string): Promise<AgentPaneRestoreOffer[]>;
  /** Removes and returns the offered records of a workspace (Restore or Don't Restore). */
  take(workspaceKey: string): Promise<AgentPaneRestoreRecord[]>;
  dispose(): void;
}

export function createAgentPaneRestoreStore(options: AgentPaneRestoreStoreOptions): AgentPaneRestoreStore {
  const now = options.now ?? Date.now;
  const findSessionId = options.findSessionId ?? findAgentSessionId;
  let records: AgentPaneRestoreRecord[] | null = null;
  /** Panes this Host started and that still run; only those are refreshed. */
  const running = new Set<string>();
  let queue: Promise<unknown> = Promise.resolve();
  let timer: { cancel(): void } | null = null;
  const serial = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch((error: unknown) => options.onError?.(error instanceof Error ? error.message : String(error)));
    return next;
  };

  async function load(): Promise<AgentPaneRestoreRecord[]> {
    if (records) return records;
    try {
      records = agentPaneRestoreFileSchema.parse(JSON.parse(await readFile(options.filePath, "utf8"))).records;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") options.onError?.("The agent pane restore file could not be read; it was reset.");
      records = [];
    }
    return records;
  }

  async function persist(): Promise<void> {
    const current = (await load()).slice(-AGENT_PANE_RESTORE_MAX_RECORDS);
    records = current;
    await mkdir(dirname(options.filePath), { recursive: true, mode: 0o700 });
    if (current.length === 0) {
      await rm(options.filePath, { force: true });
      return;
    }
    const temporary = `${options.filePath}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(agentPaneRestoreFileSchema.parse({ version: 1, records: current }))}\n`, { mode: 0o600 });
      await chmod(temporary, 0o600);
      await rename(temporary, options.filePath);
    } catch (error) {
      await rm(temporary, { force: true }).catch(() => undefined);
      throw error;
    }
  }

  async function refresh(reason: "started" | "periodic" | "shutdown" | "quit") {
    const current = await load();
    for (let index = 0; index < current.length; index += 1) {
      const record = current[index]!;
      if (!running.has(record.hostSessionId)) continue;
      const scrollback = options.readScrollback(record.hostSessionId)?.slice(-AGENT_PANE_RESTORE_SCROLLBACK_CHARS);
      const sessionId = await findSessionId({ agentId: record.agentId, cwd: record.cwd, startedAt: record.startedAt }).catch(() => undefined);
      current[index] = {
        ...record,
        ...(scrollback !== undefined ? { scrollback } : {}),
        ...(sessionId ?? record.sessionId ? { sessionId: sessionId ?? record.sessionId } : {}),
        savedAt: now(),
        reason,
      };
    }
    await persist();
  }

  function schedule() {
    if (running.size === 0) {
      timer?.cancel();
      timer = null;
      return;
    }
    if (timer) return;
    const set =
      options.setInterval ??
      ((callback: () => void, ms: number) => {
        const handle = setInterval(callback, ms);
        handle.unref?.();
        return { cancel: () => clearInterval(handle) };
      });
    timer = set(() => void serial(() => refresh("periodic")), AGENT_PANE_RESTORE_INTERVAL_MS);
  }

  return {
    started(record) {
      running.add(record.hostSessionId);
      void serial(async () => {
        const current = await load();
        records = [...current.filter((entry) => entry.hostSessionId !== record.hostSessionId), { ...record, reason: "started", savedAt: now() }];
        await refresh("started");
      });
      schedule();
    },
    ended(hostSessionId) {
      running.delete(hostSessionId);
      void serial(async () => {
        records = (await load()).filter((entry) => entry.hostSessionId !== hostSessionId);
        await persist();
      });
      schedule();
    },
    save(reason) {
      return serial(() => refresh(reason));
    },
    async offers(workspaceKey) {
      const current = await serial(load);
      const live = await options.liveHostSessions().catch(() => null);
      return current
        .filter((record) => record.workspaceKey === workspaceKey && !running.has(record.hostSessionId) && !live?.has(record.hostSessionId))
        .map((record) => ({
          hostSessionId: record.hostSessionId,
          agentId: record.agentId,
          label: record.label,
          cwd: record.cwd,
          resumable: agentResumeArgs(record.agentId, record.sessionId) !== undefined,
          ...(record.savedAt ? { savedAt: record.savedAt } : {}),
        }));
    },
    async take(workspaceKey) {
      const offered = new Set((await this.offers(workspaceKey)).map((offer) => offer.hostSessionId));
      return await serial(async () => {
        const current = await load();
        const taken = current.filter((record) => offered.has(record.hostSessionId));
        records = current.filter((record) => !offered.has(record.hostSessionId));
        await persist();
        return taken;
      });
    },
    dispose() {
      timer?.cancel();
      timer = null;
    },
  };
}
