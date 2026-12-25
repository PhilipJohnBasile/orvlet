import { useEffect, useState } from "react";
import type { ModelComparisonSummary, ModelComparisonView } from "@orvlet/shared/model-comparisons";
import type { IModelComparisonService, ModelComparisonChange } from "@orvlet/services";
import { logger } from "@/logger.js";

function applyChange(list: ModelComparisonSummary[], { comparisonId, summary }: ModelComparisonChange): ModelComparisonSummary[] {
  const without = list.filter((session) => session.id !== comparisonId);
  return summary?.councilPreset ? [...without, summary].sort((left, right) => right.updatedAt - left.updatedAt) : without;
}

export function useCouncilSessions(service: IModelComparisonService | null, selectedId: string | null) {
  const [sessions, setSessions] = useState<ModelComparisonSummary[]>([]);
  const [listError, setListError] = useState(false);
  const [selected, setSelected] = useState<{ id: string; view: ModelComparisonView | null } | null>(null);
  const [readError, setReadError] = useState<string | null>(null);

  useEffect(() => {
    if (!service) return;
    let live = true;
    let waiting: Map<string, ModelComparisonChange> | null = null;
    const subscribed = service.onDidChangeComparison((change) => {
      waiting?.set(change.comparisonId, change);
      setSessions((current) => applyChange(current, change));
    });
    const refresh = async () => {
      const changes = new Map<string, ModelComparisonChange>();
      waiting = changes;
      try {
        const all = await service.listComparisons();
        if (!live || waiting !== changes) return;
        setSessions([...changes.values()].reduce(applyChange, all.filter((session) => session.councilPreset)));
        setListError(false);
      } catch {
        if (!live || waiting !== changes) return;
        setListError(true);
        logger.warn("[council] Could not list sessions");
      } finally {
        if (waiting === changes) waiting = null;
      }
    };
    const onFocus = () => { void refresh(); };
    window.addEventListener("focus", onFocus);
    onFocus();
    return () => {
      live = false;
      window.removeEventListener("focus", onFocus);
      subscribed.dispose();
    };
  }, [service]);

  useEffect(() => {
    if (!service || !selectedId) return;
    let live = true;
    let request = 0;
    const refresh = async () => {
      const generation = ++request;
      try {
        const view = await service.getComparison({ comparisonId: selectedId });
        if (!live || generation !== request) return;
        setSelected({ id: selectedId, view });
        setReadError(null);
      } catch {
        if (!live || generation !== request) return;
        setReadError(selectedId);
        logger.warn("[council] Could not open the selected session");
      }
    };
    const subscribed = service.onDidChangeComparison((change) => {
      if (change.comparisonId === selectedId) void refresh();
    });
    const onFocus = () => { void refresh(); };
    window.addEventListener("focus", onFocus);
    onFocus();
    return () => {
      live = false;
      window.removeEventListener("focus", onFocus);
      subscribed.dispose();
    };
  }, [selectedId, service]);

  return { sessions, listError, selected: selected?.id === selectedId ? selected : null, readError: readError === selectedId && selectedId !== null };
}
