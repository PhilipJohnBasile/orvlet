// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Debounced, non-blocking on-open model picker refresh controller and hook
// (specs/model-picker-visibility.md, WS-2F). Provider-agnostic: never references provider
// names, never blocks composer typing, preserves cached models on error/offline, and
// cancels stale in-flight fetches on close, workspace switch, or unmount.
import { useEffect, useRef } from "react";

export const DEFAULT_MODEL_PICKER_REFRESH_DEBOUNCE_MS = 200;
export const DEFAULT_MODEL_PICKER_REFRESH_COOLDOWN_MS = 2_000;

export interface ModelPickerRefreshContext {
  readonly workOffline: boolean;
  readonly scopeKey: string;
}

export interface ModelPickerRefreshControllerOptions {
  debounceMs?: number;
  minIntervalMs?: number;
  runRefresh: (signal: AbortSignal) => Promise<void> | void;
  now?: () => number;
  setTimer?: (callback: () => void, ms: number) => ReturnType<typeof setTimeout>;
  clearTimer?: (handle: ReturnType<typeof setTimeout>) => void;
}

export interface ModelPickerRefreshController {
  onOpenChange(open: boolean, context: ModelPickerRefreshContext): void;
  dispose(): void;
}

/**
 * Pure controller for debounced, rate-limited, cancellable model-picker catalog refreshes.
 * Keeps cached picker data untouched when offline or when a refresh rejects.
 */
export function createModelPickerRefreshController(
  options: ModelPickerRefreshControllerOptions,
): ModelPickerRefreshController {
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_MODEL_PICKER_REFRESH_DEBOUNCE_MS);
  const minIntervalMs = Math.max(0, options.minIntervalMs ?? DEFAULT_MODEL_PICKER_REFRESH_COOLDOWN_MS);
  const now = options.now ?? (() => Date.now());
  const setTimer = options.setTimer ?? ((cb, ms) => setTimeout(cb, ms));
  const clearTimer = options.clearTimer ?? ((handle) => clearTimeout(handle));

  let disposed = false;
  let isOpen = false;
  let generation = 0;
  let lastScopeKey: string | undefined;
  let lastAttemptAt = Number.NEGATIVE_INFINITY;
  let pendingTimer: ReturnType<typeof setTimeout> | undefined;
  let activeController: AbortController | undefined;

  const cancelPendingTimer = () => {
    if (pendingTimer !== undefined) {
      clearTimer(pendingTimer);
      pendingTimer = undefined;
    }
  };

  const abortInFlight = () => {
    if (activeController) {
      activeController.abort();
      activeController = undefined;
    }
  };

  return {
    onOpenChange(open: boolean, context: ModelPickerRefreshContext): void {
      if (disposed) return;
      const scopeChanged = lastScopeKey !== undefined && lastScopeKey !== context.scopeKey;
      if (scopeChanged) {
        generation += 1;
        cancelPendingTimer();
        abortInFlight();
        lastAttemptAt = Number.NEGATIVE_INFINITY;
      }
      lastScopeKey = context.scopeKey;
      isOpen = open;

      if (!open) {
        generation += 1;
        cancelPendingTimer();
        abortInFlight();
        return;
      }

      if (context.workOffline) {
        generation += 1;
        cancelPendingTimer();
        abortInFlight();
        return;
      }

      const elapsed = now() - lastAttemptAt;
      if (elapsed >= 0 && elapsed < minIntervalMs) {
        return;
      }

      generation += 1;
      const scheduledGeneration = generation;
      cancelPendingTimer();

      const execute = () => {
        pendingTimer = undefined;
        if (disposed || !isOpen || scheduledGeneration !== generation) return;
        abortInFlight();
        const controller = new AbortController();
        activeController = controller;
        lastAttemptAt = now();
        let pending: Promise<void> | void;
        try {
          pending = options.runRefresh(controller.signal);
        } catch {
          if (activeController === controller) activeController = undefined;
          return;
        }
        void Promise.resolve(pending)
          .catch(() => {
            // Preserve the cached model catalog on transient or offline failures.
          })
          .finally(() => {
            if (activeController === controller) {
              activeController = undefined;
            }
          });
      };

      if (debounceMs === 0) {
        execute();
      } else {
        pendingTimer = setTimer(execute, debounceMs);
      }
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      isOpen = false;
      generation += 1;
      cancelPendingTimer();
      abortInFlight();
    },
  };
}

/**
 * React hook that triggers a debounced, non-blocking catalog refresh when the composer model
 * picker opens, cancelling stale requests on close, workspace change, or unmount.
 */
export function useModelPickerOnOpenRefresh(params: {
  open: boolean;
  workOffline: boolean;
  scopeKey: string;
  debounceMs?: number;
  minIntervalMs?: number;
  runRefresh: (signal: AbortSignal) => Promise<void> | void;
}): void {
  const { open, workOffline, scopeKey, debounceMs, minIntervalMs, runRefresh } = params;
  const runRefreshRef = useRef(runRefresh);
  runRefreshRef.current = runRefresh;

  const controllerRef = useRef<ModelPickerRefreshController | null>(null);
  if (!controllerRef.current) {
    controllerRef.current = createModelPickerRefreshController({
      ...(debounceMs !== undefined ? { debounceMs } : {}),
      ...(minIntervalMs !== undefined ? { minIntervalMs } : {}),
      runRefresh: (signal) => runRefreshRef.current(signal),
    });
  }

  useEffect(() => {
    controllerRef.current?.onOpenChange(open, { workOffline, scopeKey });
  }, [open, workOffline, scopeKey]);

  useEffect(() => {
    const controller = controllerRef.current;
    return () => {
      controller?.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, []);
}
