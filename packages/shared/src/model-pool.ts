/**
 * One resident copy per key and a wall-clock budget that really returns (row 2740). Ported from the owner's
 * `model_pool.py` and `model_router._budgeted` (earlier project, MIT, sole-authored). Pure: the loader and the
 * task are supplied by the caller.
 *
 * Two traps the source project hit: two callers loaded the same model twice (a check-then-set race), and a
 * per-call executor that was waited on defeated the timeout. Here concurrent `get`s share one in-flight load,
 * and `runWithBudget` resolves at the deadline without waiting for the task to finish.
 */
export class ResidentPool<T> {
  private readonly loaded = new Map<string, T>();
  private readonly loading = new Map<string, Promise<T>>();

  /** The resident value for `key`, loading it once however many callers ask at the same time. */
  get(key: string, load: () => Promise<T>): Promise<T> {
    const have = this.loaded.get(key);
    if (have !== undefined) return Promise.resolve(have);
    const pending = this.loading.get(key);
    if (pending) return pending;
    const started = load().then(
      (value) => {
        this.loaded.set(key, value);
        this.loading.delete(key);
        return value;
      },
      (error: unknown) => {
        // A failed load is not cached: the next caller tries again.
        this.loading.delete(key);
        throw error;
      },
    );
    this.loading.set(key, started);
    return started;
  }

  /** Starts loading in the background; a failure is swallowed here and surfaces on the next `get`. */
  warm(key: string, load: () => Promise<T>): void {
    void this.get(key, load).catch(() => undefined);
  }

  has(key: string): boolean {
    return this.loaded.has(key);
  }

  evict(key: string): void {
    this.loaded.delete(key);
  }
}

export type BudgetedResult<T> = { status: "ok"; value: T } | { status: "timeout" } | { status: "failed"; error: unknown };

/**
 * Runs `task` and returns at `budgetMs` even if it is still running. The task gets an AbortSignal that is
 * aborted at the deadline so a cooperative task can stop; an uncooperative one keeps running but no longer
 * holds the caller.
 */
export async function runWithBudget<T>(task: (signal: AbortSignal) => Promise<T>, budgetMs: number): Promise<BudgetedResult<T>> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<BudgetedResult<T>>((resolve) => {
    timer = setTimeout(() => {
      controller.abort(new Error(`The call exceeded its budget of ${budgetMs} ms.`));
      resolve({ status: "timeout" });
    }, budgetMs);
  });
  const work = task(controller.signal).then(
    (value): BudgetedResult<T> => ({ status: "ok", value }),
    (error: unknown): BudgetedResult<T> => ({ status: "failed", error }),
  );
  try {
    return await Promise.race([work, deadline]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
