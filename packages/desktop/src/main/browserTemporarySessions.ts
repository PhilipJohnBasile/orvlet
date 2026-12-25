import { createHash, randomUUID } from "node:crypto";
import {
  TEMPORARY_BROWSER_PARTITION_PREFIX,
  isTemporaryBrowserPartition,
  type BrowserTemporarySessionEndResult,
  type BrowserTemporarySessionOpenRequest,
  type BrowserTemporarySessionOpenResult,
  type BrowserTemporarySessionPromoteResult,
} from "@orvlet/shared";
import { EMBEDDED_BROWSER_PARTITION } from "./embeddedBrowserPartition.js";

/**
 * Temporary signed-out browser sessions (specs/browser-use.md, "Temporary signed-out sessions").
 *
 * Each session is one Electron partition without the `persist:` prefix: Chromium keeps its
 * cookies, caches, service workers and other web storage in memory only, so ending the session or
 * quitting Orvlet discards everything and an abrupt restart always starts fresh. Main owns the
 * partition names, the session preparation and the cleanup; nothing is ever imported into a
 * temporary session and no tab of one ever falls back to a shared or persistent profile. Keeping a
 * sign-in is a separate explicit choice that copies only site cookies into the regular profile.
 */

const TASK_ID_PATTERN = /^[a-z0-9_-]{1,100}$/u;

/** `orvlet-browser-temporary-user-<uuid>` for a window's own session. */
export function temporaryBrowserUserPartition(): string {
  return `${TEMPORARY_BROWSER_PARTITION_PREFIX}user-${randomUUID()}`;
}

/**
 * `orvlet-browser-temporary-task-<id>`; ids outside `[a-z0-9_-]{1,100}` are replaced by a hash,
 * mirroring the per-task persistent profile naming.
 */
export function temporaryBrowserTaskPartition(taskId: string): string {
  const id = TASK_ID_PATTERN.test(taskId)
    ? taskId
    : `h-${createHash("sha256").update(taskId).digest("hex").slice(0, 40)}`;
  return `${TEMPORARY_BROWSER_PARTITION_PREFIX}task-${id}`;
}

/** One site cookie of a temporary session, as the promotion copies it. */
export interface BrowserTemporarySessionCookie {
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expirationDate?: number;
  sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
}

interface CookieStoreLike {
  get(filter: {
    url?: string;
    name?: string;
    domain?: string;
    path?: string;
    secure?: boolean;
    session?: boolean;
  }): Promise<BrowserTemporarySessionCookie[]>;
  set(details: BrowserTemporarySessionCookieSetDetails): Promise<void>;
}

/** The `cookies.set` details of one promoted cookie: its exact origin, nothing else. */
export interface BrowserTemporarySessionCookieSetDetails {
  url: string;
  name: string;
  value: string;
  domain?: string;
  path?: string;
  secure?: boolean;
  httpOnly?: boolean;
  expirationDate?: number;
  sameSite?: "unspecified" | "no_restriction" | "lax" | "strict";
}

/** The Electron session surface a temporary partition uses. */
export interface BrowserTemporarySessionStorage {
  clearCache(): Promise<void>;
  clearStorageData(options?: unknown): Promise<void>;
  cookies?: CookieStoreLike;
}

/** The `cookies.set` details of one promoted cookie: its exact origin, nothing else. */
export function temporaryCookiePromotionDetails(
  cookie: BrowserTemporarySessionCookie,
): BrowserTemporarySessionCookieSetDetails {
  const host = (cookie.domain ?? "").replace(/^\./u, "");
  const url = `${cookie.secure ? "https" : "http"}://${host}${cookie.path ?? "/"}`;
  return {
    url,
    name: cookie.name,
    value: cookie.value,
    ...(cookie.domain ? { domain: cookie.domain } : {}),
    path: cookie.path ?? "/",
    ...(cookie.secure === undefined ? {} : { secure: cookie.secure }),
    ...(cookie.httpOnly === undefined ? {} : { httpOnly: cookie.httpOnly }),
    ...(cookie.expirationDate === undefined ? {} : { expirationDate: cookie.expirationDate }),
    ...(cookie.sameSite === undefined ? {} : { sameSite: cookie.sameSite }),
  };
}

export interface TemporaryBrowserSessionSummary {
  temporarySessionId: string;
  partition: string;
  kind: "window" | "task";
  taskId?: string;
  windowId: number;
  workspaceKey: string;
  remoteSessionId?: string;
  createdAt: number;
}

interface TemporaryBrowserSessionRecord extends TemporaryBrowserSessionSummary {
  taskId?: string;
}

interface Logger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

export class BrowserTemporarySessions {
  private readonly sessions = new Map<string, TemporaryBrowserSessionRecord>();
  /** Partitions this process ever allocated; a guest may attach to one even after its session ended. */
  private readonly allocatedPartitions = new Set<string>();
  private readonly taskIndex = new Map<string, string>();
  private readonly preparedPartitions = new Set<string>();
  /** Electron Session object -> partition name, so a guest's session identifies its profile. */
  private readonly partitionsBySession = new WeakMap<object, string>();
  private clearWork: Promise<void> = Promise.resolve();

  constructor(
    private readonly deps: {
      fromPartition: (partition: string) => BrowserTemporarySessionStorage;
      /** Installs permission, protocol and network policy on a temporary partition's session. */
      prepareSession?: (partition: string) => void;
      logger: Logger;
    },
  ) {}

  /**
   * Allocates (or, for a task, returns) the session's nonpersistent partition. The tab must use
   * exactly this partition; nothing is imported and no other profile is ever substituted.
   */
  open(
    request: BrowserTemporarySessionOpenRequest & { windowId: number },
  ): BrowserTemporarySessionOpenResult {
    const workspaceKey = request.workspaceKey.trim();
    const taskId = request.sessionId?.trim();
    if (taskId) {
      const existingPartition = this.taskIndex.get(taskId);
      const existing = existingPartition ? this.sessions.get(existingPartition) : undefined;
      if (existing) {
        return {
          partition: existing.partition,
          temporarySessionId: existing.temporarySessionId,
          kind: "task",
          reused: true,
        };
      }
      const partition = temporaryBrowserTaskPartition(taskId);
      const record = this.record({
        partition,
        kind: "task",
        taskId,
        windowId: request.windowId,
        workspaceKey,
        ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
      });
      return {
        partition: record.partition,
        temporarySessionId: record.temporarySessionId,
        kind: "task",
        reused: false,
      };
    }
    const partition = temporaryBrowserUserPartition();
    const record = this.record({
      partition,
      kind: "window",
      windowId: request.windowId,
      workspaceKey,
      ...(request.remoteSessionId ? { remoteSessionId: request.remoteSessionId } : {}),
    });
    return {
      partition: record.partition,
      temporarySessionId: record.temporarySessionId,
      kind: "window",
      reused: false,
    };
  }

  private record(
    input: Omit<TemporaryBrowserSessionRecord, "temporarySessionId" | "createdAt">,
  ): TemporaryBrowserSessionRecord {
    const sessionRecord: TemporaryBrowserSessionRecord = {
      ...input,
      temporarySessionId: randomUUID(),
      createdAt: Date.now(),
    };
    this.sessions.set(sessionRecord.partition, sessionRecord);
    this.allocatedPartitions.add(sessionRecord.partition);
    if (sessionRecord.taskId) this.taskIndex.set(sessionRecord.taskId, sessionRecord.partition);
    this.preparePartition(sessionRecord.partition);
    this.deps.logger.info("[browser-temporary] opened a temporary signed-out session", {
      kind: sessionRecord.kind,
      workspaceKey: sessionRecord.workspaceKey,
    });
    return sessionRecord;
  }

  /** Prepares an allocated temporary partition's session once, before its first guest attaches. */
  preparePartition(partition: string): boolean {
    if (!isTemporaryBrowserPartition(partition)) return false;
    if (!this.allocatedPartitions.has(partition)) return false;
    if (!this.preparedPartitions.has(partition)) {
      this.noteSessionObject(partition);
      this.deps.prepareSession?.(partition);
      this.preparedPartitions.add(partition);
    }
    return true;
  }

  /** The temporary partition whose Electron session is `session`, if any. */
  partitionOfSession(session: object | undefined): string | undefined {
    return session ? this.partitionsBySession.get(session) : undefined;
  }

  private noteSessionObject(partition: string): void {
    try {
      this.partitionsBySession.set(this.deps.fromPartition(partition), partition);
    } catch {
      // Unavailable sessions cannot host guests either.
    }
  }

  isAllocated(partition: unknown): partition is string {
    return typeof partition === "string" && this.allocatedPartitions.has(partition);
  }

  isLive(partition: string): boolean {
    return this.sessions.has(partition);
  }

  sessionFor(partition: string): TemporaryBrowserSessionSummary | undefined {
    const record = this.sessions.get(partition);
    if (!record) return undefined;
    const { kind, taskId, windowId, workspaceKey, remoteSessionId, createdAt, temporarySessionId } =
      record;
    return {
      temporarySessionId,
      partition,
      kind,
      ...(taskId ? { taskId } : {}),
      windowId,
      workspaceKey,
      ...(remoteSessionId ? { remoteSessionId } : {}),
      createdAt,
    };
  }

  list(): TemporaryBrowserSessionSummary[] {
    return [...this.sessions.keys()].flatMap((partition) => {
      const summary = this.sessionFor(partition);
      return summary ? [summary] : [];
    });
  }

  /**
   * The nonpersistent partition an agent tab of `taskId` must use while that task has a live
   * temporary session; null when the ordinary profile decision applies. This is the explicit task
   * sharing: the user's manual tabs and the task's agent tabs share one signed-out profile.
   */
  partitionForAgentTab(taskId: string | undefined): string | null {
    const id = taskId?.trim();
    if (!id) return null;
    const partition = this.taskIndex.get(id);
    return partition && this.sessions.has(partition) ? partition : null;
  }

  /**
   * Ends a session this window opened and discards its storage now. A task session is ended the
   * same way (or when its task is released); only another window's session is refused.
   */
  async end(
    partition: string,
    windowId: number,
  ): Promise<BrowserTemporarySessionEndResult> {
    const record = this.sessions.get(partition);
    if (!record) return { ended: false, reason: "unknown" };
    if (record.windowId !== windowId) return { ended: false, reason: "window-mismatch" };
    await this.discard(record);
    return { ended: true };
  }

  /** A window closed: every session it opened is over and its storage is discarded. */
  async endForWindow(windowId: number): Promise<number> {
    const owned = [...this.sessions.values()].filter((record) => record.windowId === windowId);
    for (const record of owned) await this.discard(record);
    return owned.length;
  }

  /** The Local Host released tasks (archived or deleted): their temporary sessions are over. */
  async endForTasks(taskIds: readonly string[]): Promise<number> {
    let ended = 0;
    for (const taskId of new Set(taskIds)) {
      const partition = this.taskIndex.get(taskId);
      const record = partition ? this.sessions.get(partition) : undefined;
      if (!record) continue;
      await this.discard(record);
      ended += 1;
    }
    return ended;
  }

  /** "Clear all browser data" also empties every live temporary session (it stays open). */
  async clearLiveStorage(): Promise<void> {
    for (const record of this.sessions.values()) {
      await this.clearStorage(record.partition);
    }
  }

  /**
   * The separate explicit choice: copies this session's site cookies into the regular browser
   * profile. Nothing else (storage, cache, the session itself) is promoted, and nothing is copied
   * without this request.
   */
  async promoteCookies(
    partition: string,
    windowId: number,
  ): Promise<BrowserTemporarySessionPromoteResult> {
    const record = this.sessions.get(partition);
    if (!record) return { promoted: false, cookies: 0, reason: "unknown" };
    if (record.windowId !== windowId) {
      return { promoted: false, cookies: 0, reason: "window-mismatch" };
    }
    const source = this.deps.fromPartition(partition);
    const target = this.deps.fromPartition(EMBEDDED_BROWSER_PARTITION);
    if (!source.cookies || !target.cookies) {
      this.deps.logger.warn("[browser-temporary] cookie promotion is unavailable");
      return { promoted: false, cookies: 0 };
    }
    const cookies = await source.cookies.get({});
    let copied = 0;
    for (const cookie of cookies) {
      try {
        await target.cookies.set(temporaryCookiePromotionDetails(cookie));
        copied += 1;
      } catch {
        this.deps.logger.warn("[browser-temporary] promoting one cookie failed", {
          name: cookie.name,
        });
      }
    }
    this.deps.logger.info("[browser-temporary] promoted temporary session sign-ins", {
      kind: record.kind,
      cookies: copied,
    });
    return { promoted: true, cookies: copied };
  }

  private async discard(record: TemporaryBrowserSessionRecord): Promise<void> {
    this.sessions.delete(record.partition);
    if (record.taskId && this.taskIndex.get(record.taskId) === record.partition) {
      this.taskIndex.delete(record.taskId);
    }
    await this.clearStorage(record.partition);
    this.deps.logger.info("[browser-temporary] ended a temporary signed-out session", {
      kind: record.kind,
      workspaceKey: record.workspaceKey,
    });
  }

  private clearStorage(partition: string): Promise<void> {
    // Serialized: one clear of an in-memory session at a time.
    const work = this.clearWork.then(async () => {
      try {
        const target = this.deps.fromPartition(partition);
        await target.clearStorageData();
        await target.clearCache();
      } catch (error) {
        this.deps.logger.warn("[browser-temporary] clearing a temporary session failed", {
          error: error instanceof Error ? error.name : "unknown",
        });
      }
    });
    this.clearWork = work.catch(() => undefined);
    return work;
  }
}

let current: BrowserTemporarySessions | null = null;

/** Main registers its single instance at startup; window code reads it without extra wiring. */
export function setBrowserTemporarySessions(sessions: BrowserTemporarySessions | null): void {
  current = sessions;
}

export function getBrowserTemporarySessions(): BrowserTemporarySessions | null {
  return current;
}
