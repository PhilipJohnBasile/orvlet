// Projection of the local Host's attempt sets (specs/attempts.md). The Host owns the state; this
// hook keeps the latest snapshots it listed or announced, nothing else.
import { useEffect, useState } from "react";
import type { AttemptSetSnapshot } from "@orvlet/shared";
import type { IAttemptService } from "@orvlet/services";
import { logger } from "@/logger.js";

function upsert(sets: readonly AttemptSetSnapshot[], next: AttemptSetSnapshot): AttemptSetSnapshot[] {
  const rest = sets.filter((set) => set.setId !== next.setId);
  return [next, ...rest].sort((left, right) => right.createdAt - left.createdAt);
}

/** Open (not closed) sets of every project of the local Host, newest first. */
export function useAttemptSets(service: IAttemptService | null | undefined): AttemptSetSnapshot[] {
  const [sets, setSets] = useState<AttemptSetSnapshot[]>([]);
  useEffect(() => {
    if (!service) return;
    let disposed = false;
    const subscription = service.onDidChangeSet((next) => {
      if (!disposed) setSets((current) => (next.status === "closed" ? current.filter((set) => set.setId !== next.setId) : upsert(current, next)));
    });
    void service
      .listAttemptSets()
      .then((listed) => {
        if (!disposed) setSets((current) => listed.reduce((result, set) => upsert(result, set), current));
      })
      .catch((error: unknown) => logger.warn("[attempts] could not list attempt sets", error));
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [service]);
  return sets;
}

/** One set, kept in sync with the Host's events. */
export function useAttemptSet(service: IAttemptService | null | undefined, setId: string): AttemptSetSnapshot | null {
  const [set, setSet] = useState<AttemptSetSnapshot | null>(null);
  useEffect(() => {
    if (!service) return;
    let disposed = false;
    const subscription = service.onDidChangeSet((next) => {
      if (!disposed && next.setId === setId) setSet(next);
    });
    void service
      .getAttemptSet({ setId })
      .then((current) => {
        if (!disposed && current) setSet((existing) => (existing && existing.updatedAt > current.updatedAt ? existing : current));
      })
      .catch((error: unknown) => logger.warn("[attempts] could not read the attempt set", error));
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [service, setId]);
  return set;
}
