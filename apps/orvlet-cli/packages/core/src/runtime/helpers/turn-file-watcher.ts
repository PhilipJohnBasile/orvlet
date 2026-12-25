// Live file-change notices (specs/file-watcher-interruption.md). While a turn runs, the runtime
// watches the files the agent has read or written in this session. When one of them changes on disk
// and the change is not the agent's own last read or write, a notice goes into the running turn so
// the model re-reads the file and adjusts its plan before it acts on stale content. The Edit/Write
// stale-file guard stays in place; this only tells the model earlier.
import { watch, type FSWatcher } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { normalizeReadFileStateMtimeMs, readFileStateContentMatches } from "../../tool/read-file-state.js";
import type { ReadFileStateEntry, ReadFileStateMap } from "../../tool/types.js";

/** Files watched at once; the most recently read or written ones win. */
export const TURN_FILE_WATCH_MAX_FILES = 256;
/** How often the watcher picks up files read or written since it started. */
export const TURN_FILE_WATCH_RESCAN_MS = 500;
/** Wait after a change event before checking (editors write in several steps). */
export const TURN_FILE_WATCH_SETTLE_MS = 300;
/** Paths listed in one notice. */
export const TURN_FILE_WATCH_NOTICE_MAX_PATHS = 10;
const CONTENT_COMPARE_MAX_BYTES = 1024 * 1024;

export interface TurnFileChange {
  path: string;
  kind: "modified" | "deleted";
}

export interface TurnFileWatcherOptions {
  readFileState: ReadFileStateMap;
  workspaceRoot: string;
  notify: (changes: readonly TurnFileChange[]) => void;
  rescanMs?: number;
  settleMs?: number;
  maxFiles?: number;
}

function isFullRead(entry: ReadFileStateEntry): boolean {
  return !entry.isPartialView && (entry.offset ?? 1) <= 1 && entry.limit === undefined;
}

/** The newest read-state entry per absolute path. */
function latestEntries(state: ReadFileStateMap, root: string): Map<string, ReadFileStateEntry> {
  const latest = new Map<string, ReadFileStateEntry>();
  for (const entry of state.values()) {
    const path = isAbsolute(entry.path) ? entry.path : resolve(root, entry.path);
    const current = latest.get(path);
    if (!current || current.readAt.getTime() <= entry.readAt.getTime()) latest.set(path, entry);
  }
  return latest;
}

export function formatTurnFileChangeNotice(changes: readonly TurnFileChange[], workspaceRoot: string): string {
  const shown = changes.slice(0, TURN_FILE_WATCH_NOTICE_MAX_PATHS);
  const display = (path: string) => {
    const rel = relative(workspaceRoot, path);
    return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : path;
  };
  const lines = [
    "<file-change-notice>",
    "These files changed on disk while you were working, after you last read or wrote them (by the user, another program or a command):",
    ...shown.map((change) => `- ${display(change.path)} (${change.kind})`),
  ];
  if (changes.length > shown.length) lines.push(`- and ${changes.length - shown.length} more`);
  lines.push(
    "Your earlier view of these files is out of date. Read them again before you edit them, and adjust your plan if the change affects it. Do not undo the change unless the user asked for that.",
    "</file-change-notice>",
  );
  return lines.join("\n");
}

export class TurnFileWatcher {
  private readonly watchers = new Map<string, FSWatcher>();
  private observed = new WeakSet<ReadFileStateEntry>();
  private readonly settleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Revisions already reported per path, so one change is announced once. */
  private readonly reported = new Map<string, string>();
  private rescanTimer: ReturnType<typeof setInterval> | undefined;
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private pending: TurnFileChange[] = [];
  private running = false;

  constructor(private readonly options: TurnFileWatcherOptions) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    // Attaching to session history is not a change. Otherwise a late notice can trigger
    // another notice on every follow-up turn until the model reads the file again.
    this.observed = new WeakSet(this.options.readFileState.values());
    this.rescan();
    this.rescanTimer = setInterval(() => this.rescan(), this.options.rescanMs ?? TURN_FILE_WATCH_RESCAN_MS);
    this.rescanTimer.unref?.();
  }

  stop(): void {
    this.running = false;
    if (this.rescanTimer) clearInterval(this.rescanTimer);
    if (this.flushTimer) clearTimeout(this.flushTimer);
    for (const timer of this.settleTimers.values()) clearTimeout(timer);
    for (const watcher of this.watchers.values()) watcher.close();
    this.rescanTimer = undefined;
    this.flushTimer = undefined;
    this.settleTimers.clear();
    this.watchers.clear();
    this.pending = [];
  }

  watchedPaths(): string[] {
    return [...this.watchers.keys()];
  }

  private rescan(): void {
    if (!this.running) return;
    const latest = [...latestEntries(this.options.readFileState, this.options.workspaceRoot).entries()]
      .sort((a, b) => b[1].readAt.getTime() - a[1].readAt.getTime())
      .slice(0, this.options.maxFiles ?? TURN_FILE_WATCH_MAX_FILES);
    const wanted = new Set(latest.map(([path]) => path));
    for (const [path, watcher] of this.watchers) {
      if (wanted.has(path)) continue;
      watcher.close();
      this.watchers.delete(path);
    }
    for (const [path, entry] of latest) {
      // Check new reads once to catch changes before the first native event, including
      // a deletion between the read and watch installation.
      if (!this.observed.has(entry)) {
        this.observed.add(entry);
        this.schedule(path);
      }
      if (this.watchers.has(path)) continue;
      try {
        const watcher = watch(path, { persistent: false }, () => this.schedule(path));
        watcher.on("error", () => {
          watcher.close();
          this.watchers.delete(path);
          this.schedule(path);
        });
        this.watchers.set(path, watcher);
      } catch {
        // Retry on the next rescan. A failed attachment alone is not a new change.
      }
    }
  }

  private schedule(path: string): void {
    if (!this.running) return;
    const existing = this.settleTimers.get(path);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.settleTimers.delete(path);
      void this.check(path);
    }, this.options.settleMs ?? TURN_FILE_WATCH_SETTLE_MS);
    timer.unref?.();
    this.settleTimers.set(path, timer);
  }

  private async check(path: string): Promise<void> {
    if (!this.running) return;
    const change = await this.detect(path);
    if (!change || !this.running) return;
    // The agent's own write records its read state right after writing: look once more before
    // reporting, so a write still being recorded is not announced as someone else's change.
    await new Promise((done) => setTimeout(done, 150));
    const confirmed = await this.detect(path);
    if (!confirmed || !this.running) return;
    const key = confirmed.revision;
    if (this.reported.get(path) === key) return;
    this.reported.set(path, key);
    this.pending.push({ path, kind: confirmed.kind });
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => this.flush(), 100);
      this.flushTimer.unref?.();
    }
  }

  private async detect(path: string): Promise<{ kind: TurnFileChange["kind"]; revision: string } | undefined> {
    const entry = latestEntries(this.options.readFileState, this.options.workspaceRoot).get(path);
    if (!entry) return undefined;
    let current;
    try {
      current = await stat(path);
    } catch {
      return { kind: "deleted", revision: "deleted" };
    }
    if (!current.isFile()) return undefined;
    const mtimeMs = normalizeReadFileStateMtimeMs(current.mtimeMs);
    const revision = `${mtimeMs}:${current.size}`;
    const knownMtime = normalizeReadFileStateMtimeMs(entry.mtimeMs);
    const sizeChanged = entry.sizeBytes !== undefined && entry.sizeBytes !== current.size;
    const mtimeAdvanced = knownMtime !== undefined && mtimeMs !== undefined && mtimeMs > knownMtime;
    if (!sizeChanged && !mtimeAdvanced) return undefined;
    if (!sizeChanged && isFullRead(entry) && current.size <= CONTENT_COMPARE_MAX_BYTES) {
      // Touched but unchanged content is not a change the agent needs to hear about.
      try {
        if (readFileStateContentMatches(entry, await readFile(path, "utf8"))) return undefined;
      } catch {
        return undefined;
      }
    }
    return { kind: "modified", revision };
  }

  private flush(): void {
    this.flushTimer = undefined;
    if (!this.running || this.pending.length === 0) return;
    const changes = this.pending;
    this.pending = [];
    this.options.notify(changes);
  }
}
