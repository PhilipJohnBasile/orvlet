// Deterministic optimistic mutation helper with rollback and inline error state for PR actions
// (specs/runtime-and-ui-performance.md §4).
import { useCallback, useState } from "react";

export interface OptimisticPullRequestActionConfig<TSnapshot, TResult> {
  captureSnapshot: () => TSnapshot;
  applyOptimistic: () => void;
  execute: () => Promise<TResult>;
  commit?: (result: TResult) => void;
  rollback: (snapshot: TSnapshot) => void;
  onPendingChange?: (pending: boolean) => void;
  onError?: (message: string | null) => void;
  fallbackErrorMessage: string;
}

export type OptimisticPullRequestActionOutcome<TResult> =
  | { ok: true; result: TResult }
  | { ok: false; error: string };

export function extractPullRequestActionError(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message.trim();
  }
  if (typeof error === "string" && error.trim().length > 0) {
    return error.trim();
  }
  return fallback;
}

export async function runOptimisticPullRequestAction<TSnapshot, TResult>(
  config: OptimisticPullRequestActionConfig<TSnapshot, TResult>,
): Promise<OptimisticPullRequestActionOutcome<TResult>> {
  const snapshot = config.captureSnapshot();
  config.onError?.(null);
  config.onPendingChange?.(true);
  config.applyOptimistic();
  try {
    const result = await config.execute();
    config.commit?.(result);
    config.onPendingChange?.(false);
    return { ok: true, result };
  } catch (error) {
    config.rollback(snapshot);
    const message = extractPullRequestActionError(error, config.fallbackErrorMessage);
    config.onPendingChange?.(false);
    config.onError?.(message);
    return { ok: false, error: message };
  }
}

export interface OptimisticActionTracker {
  readonly pendingKeys: ReadonlySet<string>;
  readonly errorByKey: ReadonlyMap<string, string>;
  readonly latestError: string | null;
  isPending(key: string): boolean;
  getError(key: string): string | null;
  clearError(key?: string): void;
  run<TSnapshot, TResult>(
    key: string,
    config: Omit<
      OptimisticPullRequestActionConfig<TSnapshot, TResult>,
      "onPendingChange" | "onError"
    >,
  ): Promise<OptimisticPullRequestActionOutcome<TResult>>;
}

export function useOptimisticPullRequestActions(): OptimisticActionTracker {
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [errorByKey, setErrorByKey] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [latestError, setLatestError] = useState<string | null>(null);

  const clearError = useCallback((key?: string) => {
    if (key === undefined) {
      setErrorByKey((prev) => (prev.size === 0 ? prev : new Map()));
      setLatestError(null);
      return;
    }
    setErrorByKey((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
    setLatestError(null);
  }, []);

  const run = useCallback(
    <TSnapshot, TResult>(
      key: string,
      config: Omit<
        OptimisticPullRequestActionConfig<TSnapshot, TResult>,
        "onPendingChange" | "onError"
      >,
    ) =>
      runOptimisticPullRequestAction({
        ...config,
        onPendingChange: (pending) => {
          setPendingKeys((prev) => {
            const has = prev.has(key);
            if (pending === has) return prev;
            const next = new Set(prev);
            if (pending) next.add(key);
            else next.delete(key);
            return next;
          });
        },
        onError: (message) => {
          setErrorByKey((prev) => {
            if (message === null) {
              if (!prev.has(key)) return prev;
              const next = new Map(prev);
              next.delete(key);
              return next;
            }
            const next = new Map(prev);
            next.set(key, message);
            return next;
          });
          setLatestError(message);
        },
      }),
    [],
  );

  const isPending = useCallback((key: string) => pendingKeys.has(key), [pendingKeys]);
  const getError = useCallback((key: string) => errorByKey.get(key) ?? null, [errorByKey]);

  return {
    pendingKeys,
    errorByKey,
    latestError,
    isPending,
    getError,
    clearError,
    run,
  };
}
