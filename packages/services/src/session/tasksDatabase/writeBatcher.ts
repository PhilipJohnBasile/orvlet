// Bounded atomic SQLite write-batcher for Local Host tasks-index persistence
// (specs/runtime-and-ui-performance.md §1).

export interface SqliteBatchDatabase {
  exec(sql: string): void;
  readonly isTransaction?: boolean;
}

export interface SqliteBatchCommitStats {
  batchSize: number;
  retriedBusyCount: number;
  isolatedReplay: boolean;
  durationMs: number;
}

export interface SqliteWriteBatcherStats {
  totalOperations: number;
  totalTransactions: number;
  totalCoalescedBatches: number;
  totalImmediateFlushes: number;
  totalBusyRetries: number;
  totalIsolatedReplays: number;
  pendingCount: number;
}

export interface SqliteWriteBatcherOptions {
  /** Fixed deadline (ms) from the first queued write in an empty queue. Defaults to 16 ms. */
  maxDelayMs?: number;
  /** Maximum operations coalesced into one atomic SQLite transaction. Defaults to 32. */
  maxBatchSize?: number;
  /** Bounded backoff schedule (ms) for transient SQLITE_BUSY / SQLITE_LOCKED contention. */
  retryBackoffMs?: readonly number[];
  /** Optional observer invoked after each committed transaction. */
  onCommit?: (stats: SqliteBatchCommitStats) => void;
}

export interface EnqueueSqliteWriteOptions {
  /** Flush immediately without waiting for the batch window (turn boundary, approval, error). */
  immediate?: boolean;
}

interface PendingSqliteWrite<T = unknown> {
  operation: () => T;
  resolve: (value: T) => void;
  reject: (reason: unknown) => void;
}

export const DEFAULT_SQLITE_BATCH_MAX_DELAY_MS = 16;
export const DEFAULT_SQLITE_BATCH_MAX_SIZE = 32;
export const DEFAULT_SQLITE_BUSY_RETRY_BACKOFF_MS: readonly number[] = [2, 4, 8, 16, 24];

const SQLITE_BUSY_PRIMARY_CODE = 5;
const SQLITE_LOCKED_PRIMARY_CODE = 6;

export function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { errcode?: unknown; code?: unknown; message?: unknown };
  if (typeof record.errcode === "number") {
    const primary = record.errcode & 0xff;
    if (primary === SQLITE_BUSY_PRIMARY_CODE || primary === SQLITE_LOCKED_PRIMARY_CODE) {
      return true;
    }
  }
  if (typeof record.code === "string") {
    const upper = record.code.toUpperCase();
    if (upper.startsWith("SQLITE_BUSY") || upper.startsWith("SQLITE_LOCKED")) {
      return true;
    }
  }
  if (typeof record.message === "string") {
    const lower = record.message.toLowerCase();
    if (lower.includes("database is locked") || lower.includes("database is busy") || lower.includes("sqlite_busy")) {
      return true;
    }
  }
  return false;
}

function rollbackQuietly(database: SqliteBatchDatabase): void {
  try {
    if (database.isTransaction !== false) {
      database.exec("ROLLBACK");
    }
  } catch {
    // SQLite may have already auto-rolled back on a busy or constraint error.
  }
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function monotonicNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

export class SqliteWriteBatcher {
  private readonly maxDelayMs: number;
  private readonly maxBatchSize: number;
  private readonly retryBackoffMs: readonly number[];
  private readonly onCommit?: (stats: SqliteBatchCommitStats) => void;
  private readonly resolveDatabase: () => SqliteBatchDatabase | null;
  private pending: PendingSqliteWrite[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private activeFlush: Promise<void> | null = null;
  private totalOperations = 0;
  private totalTransactions = 0;
  private totalCoalescedBatches = 0;
  private totalImmediateFlushes = 0;
  private totalBusyRetries = 0;
  private totalIsolatedReplays = 0;

  constructor(
    resolveDatabase: () => SqliteBatchDatabase | null,
    options: SqliteWriteBatcherOptions = {},
  ) {
    this.resolveDatabase = resolveDatabase;
    this.maxDelayMs = Math.max(0, options.maxDelayMs ?? DEFAULT_SQLITE_BATCH_MAX_DELAY_MS);
    this.maxBatchSize = Math.max(1, Math.trunc(options.maxBatchSize ?? DEFAULT_SQLITE_BATCH_MAX_SIZE));
    this.retryBackoffMs = options.retryBackoffMs ?? DEFAULT_SQLITE_BUSY_RETRY_BACKOFF_MS;
    this.onCommit = options.onCommit;
  }

  get pendingCount(): number {
    return this.pending.length;
  }

  getStats(): SqliteWriteBatcherStats {
    return {
      totalOperations: this.totalOperations,
      totalTransactions: this.totalTransactions,
      totalCoalescedBatches: this.totalCoalescedBatches,
      totalImmediateFlushes: this.totalImmediateFlushes,
      totalBusyRetries: this.totalBusyRetries,
      totalIsolatedReplays: this.totalIsolatedReplays,
      pendingCount: this.pending.length,
    };
  }

  enqueue<T>(operation: () => T, options: EnqueueSqliteWriteOptions = {}): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.pending.push({
        operation: operation as () => unknown,
        resolve: resolve as (value: unknown) => void,
        reject,
      });
      if (options.immediate === true || this.pending.length >= this.maxBatchSize || this.maxDelayMs === 0) {
        if (options.immediate === true) {
          this.totalImmediateFlushes += 1;
        }
        void this.flush();
        return;
      }
      this.armTimer();
    });
  }

  async flush(): Promise<void> {
    while (this.activeFlush) {
      await this.activeFlush;
    }
    if (this.pending.length === 0) {
      this.clearTimer();
      return;
    }
    const flushPromise = this.drainPendingAsync();
    this.activeFlush = flushPromise;
    try {
      await flushPromise;
    } finally {
      if (this.activeFlush === flushPromise) {
        this.activeFlush = null;
      }
    }
  }

  /**
   * Synchronous drain used on Local Host shutdown (`TaskIndexRepo.close()`) before closing
   * the SQLite connection so queued writes commit without being dropped.
   */
  flushSync(): void {
    this.clearTimer();
    while (this.pending.length > 0) {
      const batch = this.pending.splice(0, this.maxBatchSize);
      const database = this.resolveDatabase();
      if (!database) {
        const error = new Error("Task index database closed before queued writes could commit.");
        for (const item of batch) item.reject(error);
        continue;
      }
      this.commitBatchSync(database, batch);
    }
  }

  private armTimer(): void {
    if (this.timer !== null) return;
    // Queued writes keep the process alive until the fixed batch deadline.
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush();
    }, this.maxDelayMs);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private async drainPendingAsync(): Promise<void> {
    this.clearTimer();
    while (this.pending.length > 0) {
      const batch = this.pending.splice(0, this.maxBatchSize);
      const database = this.resolveDatabase();
      if (!database) {
        const error = new Error("Task index database is not initialized.");
        for (const item of batch) item.reject(error);
        continue;
      }
      await this.commitBatchAsync(database, batch);
    }
  }

  private async commitBatchAsync(
    database: SqliteBatchDatabase,
    batch: PendingSqliteWrite[],
  ): Promise<void> {
    const attemptResult = await this.executeTransactionWithBusyRetryAsync(database, batch, false);
    if (attemptResult.outcome === "committed") {
      return;
    }
    if (batch.length === 1) {
      batch[0]!.reject(attemptResult.error);
      return;
    }
    // Domain error inside a multi-op batch: roll back cleanly and replay each item individually
    // in FIFO order so valid sibling operations still commit atomically.
    this.totalIsolatedReplays += 1;
    for (const item of batch) {
      const singleResult = await this.executeTransactionWithBusyRetryAsync(database, [item], true);
      if (singleResult.outcome === "failed") {
        item.reject(singleResult.error);
      }
    }
  }

  private commitBatchSync(database: SqliteBatchDatabase, batch: PendingSqliteWrite[]): void {
    const result = this.tryCommitOnce(database, batch, false, 0);
    if (result.outcome === "committed") {
      return;
    }
    if (batch.length === 1) {
      batch[0]!.reject(result.error);
      return;
    }
    this.totalIsolatedReplays += 1;
    for (const item of batch) {
      const single = this.tryCommitOnce(database, [item], true, 0);
      if (single.outcome === "failed") {
        item.reject(single.error);
      }
    }
  }

  private async executeTransactionWithBusyRetryAsync(
    database: SqliteBatchDatabase,
    batch: PendingSqliteWrite[],
    isolatedReplay: boolean,
  ): Promise<{ outcome: "committed" } | { outcome: "failed"; error: unknown }> {
    let busyAttempts = 0;
    while (true) {
      const result = this.tryCommitOnce(database, batch, isolatedReplay, busyAttempts);
      if (result.outcome === "committed") {
        return result;
      }
      if (!isSqliteBusyError(result.error) || busyAttempts >= this.retryBackoffMs.length) {
        return result;
      }
      const delayMs = this.retryBackoffMs[busyAttempts] ?? 8;
      busyAttempts += 1;
      this.totalBusyRetries += 1;
      await sleepMs(delayMs);
    }
  }

  private tryCommitOnce(
    database: SqliteBatchDatabase,
    batch: PendingSqliteWrite[],
    isolatedReplay: boolean,
    retriedBusyCount: number,
  ): { outcome: "committed" } | { outcome: "failed"; error: unknown } {
    const startedAt = monotonicNow();
    const settled: Array<{ item: PendingSqliteWrite; value: unknown }> = [];
    let transactionStarted = false;
    try {
      database.exec("BEGIN IMMEDIATE");
      transactionStarted = true;
      for (const item of batch) {
        settled.push({ item, value: item.operation() });
      }
      database.exec("COMMIT");
      transactionStarted = false;
    } catch (error) {
      if (transactionStarted) {
        rollbackQuietly(database);
      }
      return { outcome: "failed", error };
    }

    this.totalTransactions += 1;
    this.totalOperations += batch.length;
    if (batch.length > 1) {
      this.totalCoalescedBatches += 1;
    }
    const durationMs = Math.max(0, monotonicNow() - startedAt);
    this.onCommit?.({
      batchSize: batch.length,
      retriedBusyCount,
      isolatedReplay,
      durationMs,
    });
    for (const entry of settled) {
      entry.item.resolve(entry.value);
    }
    return { outcome: "committed" };
  }
}
