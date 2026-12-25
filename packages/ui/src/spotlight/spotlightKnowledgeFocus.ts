/**
 * Pending knowledge collection focus requested by a Core Spotlight continuation
 * (specs/shortcuts-and-spotlight.md, MAC-07). Settings → Knowledge consumes it once, scrolls that
 * collection card into view, and briefly highlights it.
 */
import { useEffect, useState } from "react";
import { scrollBehavior } from "../hooks/usePrefersReducedMotion.js";

let pendingCollectionId: string | undefined;
const listeners = new Set<() => void>();

export function setPendingSpotlightKnowledgeCollection(collectionId: string): void {
  pendingCollectionId = collectionId;
  for (const listener of listeners) listener();
}

export function consumePendingSpotlightKnowledgeCollection(): string | undefined {
  const value = pendingCollectionId;
  pendingCollectionId = undefined;
  return value;
}

export function addPendingSpotlightKnowledgeCollectionListener(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tracks and scrolls a Spotlight-targeted knowledge collection card into view once loaded. */
export function useSpotlightKnowledgeCollectionFocus(
  collections: readonly { readonly id: string }[],
): string | null {
  const [focusedId, setFocusedId] = useState<string | null>(
    () => consumePendingSpotlightKnowledgeCollection() ?? null,
  );

  useEffect(
    () =>
      addPendingSpotlightKnowledgeCollectionListener(() => {
        const next = consumePendingSpotlightKnowledgeCollection();
        if (next) setFocusedId(next);
      }),
    [],
  );

  const hasMatch = focusedId !== null && collections.some((collection) => collection.id === focusedId);
  useEffect(() => {
    if (!focusedId || !hasMatch || typeof document === "undefined") return undefined;
    const nodes = document.querySelectorAll<HTMLElement>("[data-knowledge-collection-id]");
    for (const node of nodes) {
      if (node.dataset.knowledgeCollectionId === focusedId) {
        node.scrollIntoView({ block: "nearest", behavior: scrollBehavior() });
        break;
      }
    }
    const timer = setTimeout(() => {
      setFocusedId((current) => (current === focusedId ? null : current));
    }, 3_000);
    return () => clearTimeout(timer);
  }, [focusedId, hasMatch]);

  return hasMatch ? focusedId : null;
}
