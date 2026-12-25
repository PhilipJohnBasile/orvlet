// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Local-only React hook for persisted named filter views (specs/saved-filter-views.md).
import { useCallback, useEffect, useMemo, useState } from "react";
import type { z } from "zod";
import {
  createSavedView,
  deleteSavedView,
  isSavedViewDirty,
  parseSavedFilterViews,
  renameSavedView,
  SAVED_VIEWS_MAX_COUNT,
  serializeSavedFilterViews,
  updateSavedViewFilters,
  validateSavedViewName,
  type SavedFilterView,
} from "@orvlet/shared/saved-views";
import { logger } from "@/logger.js";

const SYNC_EVENT_NAME = "orvlet:saved-views-updated";
const STORAGE_WRITE_ERROR =
  "Could not save views to local storage. Free space or check storage permissions.";

export type SavedViewsStorageLike = Pick<Storage, "getItem" | "setItem">;

export interface SavedViewsHookConfig<TFilters> {
  readonly storageKey: string;
  readonly viewSchema: z.ZodType<SavedFilterView<TFilters>>;
  readonly defaultFilters: TFilters;
  readonly normalize: (filters: TFilters) => TFilters;
  readonly equals: (left: TFilters, right: TFilters) => boolean;
}

export interface UseSavedViewsOptions<TFilters> {
  config: SavedViewsHookConfig<TFilters>;
  filters: TFilters;
  onApply: (filters: TFilters) => void;
  storage?: SavedViewsStorageLike | null;
  onDeletePersist?: () => void;
}

export type SavedViewActionOutcome<TFilters> =
  | { ok: true; view?: SavedFilterView<TFilters> }
  | { ok: false; error: string };

export interface UseSavedViewsResult<TFilters> {
  readonly views: readonly SavedFilterView<TFilters>[];
  readonly selectedView: SavedFilterView<TFilters> | null;
  readonly isDirty: boolean;
  readonly isDefault: boolean;
  readonly canCreateMore: boolean;
  applyView(viewId: string): void;
  createView(name: string): SavedViewActionOutcome<TFilters>;
  updateSelectedView(): SavedViewActionOutcome<TFilters>;
  renameSelectedView(name: string): SavedViewActionOutcome<TFilters>;
  deleteSelectedView(): SavedViewActionOutcome<TFilters>;
  resetToDefault(): void;
  validateName(name: string, editingId?: string): string | null;
}

function resolveStorage(override?: SavedViewsStorageLike | null): SavedViewsStorageLike | null {
  if (override !== undefined) return override;
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function generateViewId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `view-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function readStoredViews<TFilters>(
  storage: SavedViewsStorageLike | null,
  config: SavedViewsHookConfig<TFilters>,
): SavedFilterView<TFilters>[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(config.storageKey);
    if (!raw) return [];
    return parseSavedFilterViews(JSON.parse(raw), config.viewSchema, config.normalize);
  } catch (error) {
    logger.warn("[saved-views] Failed to read saved views from local storage", {
      storageKey: config.storageKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return [];
  }
}

function writeStoredViews<TFilters>(
  storage: SavedViewsStorageLike | null,
  storageKey: string,
  views: readonly SavedFilterView<TFilters>[],
): boolean {
  if (!storage) return false;
  try {
    const serialized = serializeSavedFilterViews(views);
    storage.setItem(storageKey, serialized);
    if (storage.getItem(storageKey) !== serialized) return false;
    if (typeof window !== "undefined") {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAME, { detail: { storageKey } }));
    }
    return true;
  } catch (error) {
    logger.warn("[saved-views] Failed to write saved views to local storage", {
      storageKey,
      error: error instanceof Error ? error.message : String(error),
    });
    return false;
  }
}

export function useSavedViews<TFilters>({
  config,
  filters,
  onApply,
  storage: storageOverride,
  onDeletePersist,
}: UseSavedViewsOptions<TFilters>): UseSavedViewsResult<TFilters> {
  const storage = useMemo(() => resolveStorage(storageOverride), [storageOverride]);
  const [views, setViews] = useState<SavedFilterView<TFilters>[]>(() =>
    readStoredViews(storage, config),
  );
  const [selectedId, setSelectedId] = useState<string | null>(null);

  useEffect(() => {
    setViews(readStoredViews(storage, config));
  }, [storage, config]);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const reload = () => setViews(readStoredViews(storage, config));
    const onStorage = (event: StorageEvent) => {
      if (event.key === null || event.key === config.storageKey) reload();
    };
    const onLocalSync = (event: Event) => {
      const detail = (event as CustomEvent<{ storageKey?: string }>).detail;
      if (detail?.storageKey === config.storageKey) reload();
    };
    window.addEventListener("storage", onStorage);
    window.addEventListener(SYNC_EVENT_NAME, onLocalSync);
    return () => {
      window.removeEventListener("storage", onStorage);
      window.removeEventListener(SYNC_EVENT_NAME, onLocalSync);
    };
  }, [storage, config]);

  const selectedView = useMemo(
    () => (selectedId ? (views.find((view) => view.id === selectedId) ?? null) : null),
    [views, selectedId],
  );
  const isDirty = isSavedViewDirty(selectedView, filters, config.equals);
  const isDefault = config.equals(filters, config.defaultFilters);
  const canCreateMore = views.length < SAVED_VIEWS_MAX_COUNT;

  const commit = useCallback(
    (nextViews: SavedFilterView<TFilters>[]): boolean => {
      if (!writeStoredViews(storage, config.storageKey, nextViews)) return false;
      setViews(nextViews);
      return true;
    },
    [storage, config.storageKey],
  );

  const applyView = useCallback(
    (viewId: string) => {
      const target = views.find((view) => view.id === viewId);
      if (!target) return;
      setSelectedId(target.id);
      onApply(config.normalize(target.filters));
    },
    [views, onApply, config],
  );

  const createView = useCallback(
    (name: string): SavedViewActionOutcome<TFilters> => {
      const created = createSavedView(
        views,
        { id: generateViewId(), name, filters },
        config.normalize,
      );
      if (!created.ok) return created;
      if (!commit(created.views)) return { ok: false, error: STORAGE_WRITE_ERROR };
      setSelectedId(created.view.id);
      return { ok: true, view: created.view };
    },
    [views, filters, config, commit],
  );

  const updateSelectedView = useCallback((): SavedViewActionOutcome<TFilters> => {
    if (!selectedView) return { ok: false, error: "No saved view is selected." };
    const updated = updateSavedViewFilters(views, selectedView.id, filters, config.normalize);
    if (!updated.ok) return updated;
    if (!commit(updated.views)) return { ok: false, error: STORAGE_WRITE_ERROR };
    return { ok: true, view: updated.view };
  }, [selectedView, views, filters, config, commit]);

  const renameSelectedView = useCallback(
    (name: string): SavedViewActionOutcome<TFilters> => {
      if (!selectedView) return { ok: false, error: "No saved view is selected." };
      const renamed = renameSavedView(views, selectedView.id, name);
      if (!renamed.ok) return renamed;
      if (!commit(renamed.views)) return { ok: false, error: STORAGE_WRITE_ERROR };
      return { ok: true, view: renamed.view };
    },
    [selectedView, views, commit],
  );

  const deleteSelectedView = useCallback((): SavedViewActionOutcome<TFilters> => {
    if (!selectedView) return { ok: false, error: "No saved view is selected." };
    const removed = deleteSavedView(views, selectedView.id);
    if (!removed.deleted) return { ok: false, error: "This saved view was already removed." };
    if (!commit(removed.views)) return { ok: false, error: STORAGE_WRITE_ERROR };
    setSelectedId(null);
    onDeletePersist?.();
    return { ok: true };
  }, [selectedView, views, commit, onDeletePersist]);

  const resetToDefault = useCallback(() => {
    setSelectedId(null);
    onApply(config.normalize(config.defaultFilters));
  }, [onApply, config]);

  const validateName = useCallback(
    (name: string, editingId?: string) => validateSavedViewName(name, views, editingId),
    [views],
  );

  return {
    views,
    selectedView,
    isDirty,
    isDefault,
    canCreateMore,
    applyView,
    createView,
    updateSelectedView,
    renameSelectedView,
    deleteSelectedView,
    resetToDefault,
    validateName,
  };
}
