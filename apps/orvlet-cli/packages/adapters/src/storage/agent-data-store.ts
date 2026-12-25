// Per-agent private databases (specs/agent-data.md): one SQLite file per agent key under
// `<storage root>/cli/agent-data/`. Every statement is fixed here; the agent never supplies SQL, so
// nothing can attach or write other files.

import { createHash } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  AGENT_DATA_MAX_ENTRIES,
  AGENT_DATA_MAX_TOTAL_BYTES,
  AGENT_DATA_MAX_VALUE_BYTES,
  AgentDataKeySchema,
  type AgentDataEntry,
  type AgentDataStorePort,
} from "@orvlet/contracts";

export interface SqliteAgentDataStoreOptions {
  rootDir: string;
  /** Bounded wait for a locked file in milliseconds (default 5000 ms, 100–30000). */
  busyTimeoutMs?: number;
}

/** How often a call waiting for a locked file tries again. */
const LOCK_RETRY_MS = 25;

export interface AgentDataOperationOptions {
  readonly signal?: AbortSignal;
}

function assertNotAborted(signal?: AbortSignal): void {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  throw reason instanceof Error ? reason : new Error("Agent database operation was cancelled.");
}

/** SQLITE_BUSY / SQLITE_LOCKED from node:sqlite: another connection holds the lock. */
function isLockedError(error: unknown): boolean {
  const record = error as { errcode?: unknown; code?: unknown; message?: unknown } | null;
  const errcode = typeof record?.errcode === "number" ? record.errcode & 0xff : undefined;
  if (errcode === 5 || errcode === 6) return true;
  return typeof record?.message === "string" && /database (?:table )?is locked/iu.test(record.message);
}

/** Waits `ms`, or rejects at once when the signal aborts. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      try {
        assertNotAborted(signal);
      } catch (error) {
        reject(error);
      }
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** File name of an agent's database: a readable slug plus a hash, so keys never collide. */
export function agentDataFileName(agentKey: string): string {
  const slug = agentKey.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 64) || "agent";
  const hash = createHash("sha256").update(agentKey).digest("hex").slice(0, 12);
  return `${slug}-${hash}.sqlite`;
}

interface Row {
  key: string;
  value: string;
  updated_at: number;
}

export class SqliteAgentDataStore implements AgentDataStorePort {
  private readonly databases = new Map<string, Promise<DatabaseSync>>();
  private closed = false;

  constructor(private readonly options: SqliteAgentDataStoreOptions) {}

  private assertOpen(): void {
    if (this.closed) throw new Error("This agent database store is closed.");
  }

  private busyLimitMs(): number {
    return Math.max(100, Math.min(30_000, this.options.busyTimeoutMs ?? 5_000));
  }

  /**
   * Runs `run` (synchronous statements) and, while another connection holds the file's lock, tries
   * again every 25 ms up to the bounded busy limit. Stops at once when the signal aborts.
   */
  private async withLock<T>(signal: AbortSignal | undefined, run: () => T): Promise<T> {
    const limit = this.busyLimitMs();
    const started = Date.now();
    for (;;) {
      assertNotAborted(signal);
      this.assertOpen();
      try {
        return run();
      } catch (error) {
        if (!isLockedError(error)) throw error;
        const waited = Date.now() - started;
        if (waited >= limit) {
          throw new Error(`The agent database stayed locked for ${waited.toLocaleString("en-US")} ms.`, { cause: error });
        }
        await pause(Math.min(LOCK_RETRY_MS, limit - waited), signal);
      }
    }
  }

  /**
   * A write: takes the write lock first (BEGIN IMMEDIATE), runs `write`, and commits only if the call
   * was not cancelled meanwhile; anything else rolls back, so a cancelled call leaves nothing.
   */
  private writeTransaction<T>(db: DatabaseSync, signal: AbortSignal | undefined, write: () => T): Promise<T> {
    return this.withLock(signal, () => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = write();
        assertNotAborted(signal);
        db.exec("COMMIT");
        return result;
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // No transaction left to roll back.
        }
        throw error;
      }
    });
  }

  private async database(agentKey: string): Promise<DatabaseSync> {
    this.assertOpen();
    const db = await this.open(agentKey);
    this.assertOpen();
    return db;
  }

  private open(agentKey: string): Promise<DatabaseSync> {
    if (!agentKey.trim()) return Promise.reject(new Error("An agent database needs an agent key."));
    const existing = this.databases.get(agentKey);
    if (existing) return existing;
    const opening = (async () => {
      await mkdir(this.options.rootDir, { recursive: true, mode: 0o700 });
      this.assertOpen();
      await chmod(this.options.rootDir, 0o700);
      this.assertOpen();
      const path = join(this.options.rootDir, agentDataFileName(agentKey));
      // SQLite never blocks the event loop waiting for a lock: the store waits asynchronously
      // (withLock), so a cancelled call stops waiting at once.
      const db = new DatabaseSync(path, { timeout: 0, allowExtension: false });
      try {
        await chmod(path, 0o600);
        this.assertOpen();
        db.exec("PRAGMA busy_timeout = 0");
        await this.withLock(undefined, () => db.exec("PRAGMA journal_mode = WAL"));
        await this.withLock(undefined, () =>
          db.exec(
            "CREATE TABLE IF NOT EXISTS entries (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL)",
          ),
        );
        return db;
      } catch (error) {
        db.close();
        throw error;
      }
    })();
    this.databases.set(agentKey, opening);
    opening.catch(() => this.databases.delete(agentKey));
    return opening;
  }

  async get(
    agentKey: string,
    key: string,
    opOptions?: AgentDataOperationOptions,
  ): Promise<AgentDataEntry | undefined> {
    const signal = opOptions?.signal;
    assertNotAborted(signal);
    const checkedKey = checkKey(key);
    const db = await this.database(agentKey);
    const row = await this.withLock(signal, () =>
      db.prepare("SELECT key, value, updated_at FROM entries WHERE key = ?").get(checkedKey) as Row | undefined,
    );
    assertNotAborted(signal);
    return row
      ? { key: row.key, value: JSON.parse(row.value), updatedAt: row.updated_at }
      : undefined;
  }

  async set(
    agentKey: string,
    key: string,
    value: unknown,
    opOptions?: AgentDataOperationOptions,
  ): Promise<AgentDataEntry> {
    const signal = opOptions?.signal;
    assertNotAborted(signal);
    const checkedKey = checkKey(key);
    if (value === undefined) throw new Error("A value is required.");
    const serialized = JSON.stringify(value);
    if (serialized === undefined) throw new Error("The value is not JSON.");
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > AGENT_DATA_MAX_VALUE_BYTES) {
      throw new Error(
        `The value is ${bytes.toLocaleString("en-US")} bytes; the limit is ${AGENT_DATA_MAX_VALUE_BYTES.toLocaleString("en-US")} bytes.`,
      );
    }
    const db = await this.database(agentKey);
    const updatedAt = await this.writeTransaction(db, signal, () => {
      const exists = db.prepare("SELECT 1 AS one FROM entries WHERE key = ?").get(checkedKey);
      if (!exists) {
        const { total } = db.prepare("SELECT COUNT(*) AS total FROM entries").get() as {
          total: number;
        };
        if (total >= AGENT_DATA_MAX_ENTRIES) {
          throw new Error(
            `This agent already stores ${AGENT_DATA_MAX_ENTRIES.toLocaleString("en-US")} entries; delete some first.`,
          );
        }
      }
      // length() of TEXT counts characters; CAST to BLOB counts the UTF-8 bytes.
      const { stored } = db
        .prepare(
          "SELECT COALESCE(SUM(length(CAST(value AS BLOB))), 0) AS stored FROM entries WHERE key <> ?",
        )
        .get(checkedKey) as { stored: number };
      if (Number(stored) + bytes > AGENT_DATA_MAX_TOTAL_BYTES) {
        throw new Error(
          `This agent's values would take ${(Number(stored) + bytes).toLocaleString("en-US")} bytes; the limit is ${AGENT_DATA_MAX_TOTAL_BYTES.toLocaleString("en-US")} bytes in all. Delete some first.`,
        );
      }
      const now = Date.now();
      db.prepare(
        "INSERT INTO entries (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
      ).run(checkedKey, serialized, now);
      return now;
    });
    return { key: checkedKey, value: JSON.parse(serialized), updatedAt };
  }

  async delete(
    agentKey: string,
    key: string,
    opOptions?: AgentDataOperationOptions,
  ): Promise<boolean> {
    const signal = opOptions?.signal;
    assertNotAborted(signal);
    const checkedKey = checkKey(key);
    const db = await this.database(agentKey);
    return this.writeTransaction(
      db,
      signal,
      () => Number(db.prepare("DELETE FROM entries WHERE key = ?").run(checkedKey).changes) > 0,
    );
  }

  async list(
    agentKey: string,
    options: { prefix?: string; limit: number; signal?: AbortSignal },
  ): Promise<{ entries: Array<{ key: string; updatedAt: number }>; total: number }> {
    assertNotAborted(options.signal);
    const db = await this.database(agentKey);
    const prefix = options.prefix ?? "";
    const limit = Math.max(1, Math.min(200, Math.trunc(options.limit)));
    return this.withLock(options.signal, () => {
      // substr comparison instead of LIKE: no wildcard or escape rules to get wrong.
      const rows = db
        .prepare(
          "SELECT key, updated_at FROM entries WHERE substr(key, 1, ?) = ? ORDER BY updated_at DESC, key ASC LIMIT ?",
        )
        .all(prefix.length, prefix, limit) as Array<{ key: string; updated_at: number }>;
      const { total } = db
        .prepare("SELECT COUNT(*) AS total FROM entries WHERE substr(key, 1, ?) = ?")
        .get(prefix.length, prefix) as { total: number };
      return { entries: rows.map((row) => ({ key: row.key, updatedAt: row.updated_at })), total };
    });
  }

  /** Interrupts and closes a single agent's database handle immediately on cancellation. */
  interruptAgent(agentKey: string): void {
    const opening = this.databases.get(agentKey);
    if (!opening) return;
    this.databases.delete(agentKey);
    void opening.then(
      (db) => {
        try {
          db.close();
        } catch {
          // Already closed.
        }
      },
      () => undefined,
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const opening of this.databases.values()) {
      void opening.then(
        (db) => {
          try {
            db.close();
          } catch {
            // Already closed.
          }
        },
        () => undefined,
      );
    }
    this.databases.clear();
  }
}

function checkKey(key: string): string {
  const parsed = AgentDataKeySchema.safeParse(key);
  if (!parsed.success) throw new Error(parsed.error.issues[0]?.message ?? "Invalid key.");
  return parsed.data;
}

export function createSqliteAgentDataStore(
  options: SqliteAgentDataStoreOptions,
): AgentDataStorePort {
  return new SqliteAgentDataStore(options);
}
