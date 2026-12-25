// Settings → Knowledge (specs/knowledge-collections.md): reads the Local Host's listing and follows
// its change events. The Host owns collections and jobs; this hook keeps only the last listing.
import { useCallback, useEffect, useRef, useState } from "react";
import type { KnowledgeListing, KnowledgeWorkspaceRef } from "@orvlet/shared";
import { useOptionalServices } from "@/hooks/useServices.js";

/** Progress events arrive at most every 250 ms per collection; re-reading is coalesced to this. */
const RELOAD_DELAY_MS = 300;

export function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // RPC errors can carry a "Error: " prefix from the remote side.
  return message.replace(/^Error:\s*/u, "");
}

export function useKnowledgeCollections(workspace: KnowledgeWorkspaceRef | null) {
  const service = useOptionalServices()?.knowledgeService ?? null;
  const [listing, setListing] = useState<KnowledgeListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const workspacePath = workspace?.workspacePath;
  const workspaceIdentity = workspace?.workspaceIdentity;

  const reload = useCallback(async () => {
    if (!service) return;
    try {
      const ref = workspacePath
        ? { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }
        : null;
      setListing(await service.listCollections({ workspace: ref }));
      setError(null);
    } catch (loadError) {
      setError(errorText(loadError));
    }
  }, [service, workspaceIdentity, workspacePath]);

  useEffect(() => {
    void reload();
    if (!service) return undefined;
    const subscription = service.onDidChangeCollections(() => {
      if (timer.current) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        void reload();
      }, RELOAD_DELAY_MS);
    });
    return () => {
      subscription.dispose();
      if (timer.current) clearTimeout(timer.current);
      timer.current = null;
    };
  }, [reload, service]);

  return { service, listing, error, reload };
}
