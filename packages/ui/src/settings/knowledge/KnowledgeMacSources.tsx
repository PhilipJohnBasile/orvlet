// Settings → Knowledge → Mac sources (specs/knowledge-mac-sources.md): enrol, refresh or remove
// Notes, Mail and Calendar as sources of knowledge search. The Local Host's knowledge service owns
// enrolment and the snapshot indexes; this panel keeps only the last listing.
import { useCallback, useEffect, useRef, useState } from "react";
import type { KnowledgeMacSourceKind, KnowledgeMacSourcesListing, KnowledgeMacSourceView, KnowledgeWorkspaceRef } from "@orvlet/shared";
import type { IKnowledgeService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { errorText } from "@/settings/knowledge/useKnowledgeCollections.js";

const RELOAD_DELAY_MS = 300;

export function useKnowledgeMacSources(service: IKnowledgeService | null, workspace: KnowledgeWorkspaceRef | null) {
  const [listing, setListing] = useState<KnowledgeMacSourcesListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const workspacePath = workspace?.workspacePath;
  const workspaceIdentity = workspace?.workspaceIdentity;
  const reload = useCallback(async () => {
    if (!service?.listMacSources) return;
    try {
      const ref = workspacePath ? { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) } : null;
      setListing(await service.listMacSources({ workspace: ref }));
      setError(null);
    } catch (loadError) {
      setError(errorText(loadError));
    }
  }, [service, workspaceIdentity, workspacePath]);
  useEffect(() => {
    void reload();
    if (!service) return undefined;
    const subscription = service.onDidChangeCollections((change) => {
      if (change.kind !== "mac-sources" || timer.current) return;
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
  return { listing, error, reload };
}

function stateText(source: KnowledgeMacSourceView): string {
  const refreshed = source.refreshedAt ? new Date(source.refreshedAt).toLocaleString() : "";
  switch (source.state) {
    case "not-enrolled":
      return source.connectorEnabled
        ? `Not searched. ${source.scope}`
        : `Turn on ${source.label} in Settings → Connectors to enroll it; Orvlet reads it with that connector's permission.`;
    case "connector-off":
      return `Not searched: the ${source.label} connector is off in Settings → Connectors, so its index was deleted.`;
    case "needs-refresh":
      return "Enrolled, not indexed yet. Choose Refresh.";
    case "queued":
      return "Waiting to refresh…";
    case "refreshing":
      return "Refreshing…";
    case "ready":
      return `${source.items} ${source.items === 1 ? "item" : "items"} indexed ${refreshed}. ${source.scope}`;
    case "failed":
      return `Refresh failed: ${source.error ?? "unknown error"}`;
  }
}

export function KnowledgeMacSources({
  service,
  workspace,
  listing,
  reload,
}: {
  service: IKnowledgeService;
  workspace: KnowledgeWorkspaceRef | null;
  listing: KnowledgeMacSourcesListing;
  reload: () => Promise<void>;
}) {
  const [busy, setBusy] = useState<KnowledgeMacSourceKind | null>(null);
  const act = async (kind: KnowledgeMacSourceKind, operation: "enroll" | "refresh" | "revoke") => {
    setBusy(kind);
    try {
      const request = { workspace, kind };
      if (operation === "enroll") await service.enrollMacSource(request);
      else if (operation === "refresh") await service.refreshMacSource(request);
      else await service.revokeMacSource(request);
      await reload();
    } catch (error) {
      toast(`Could not ${operation === "revoke" ? "remove" : operation} the source: ${errorText(error)}`, { variant: "warning" });
    } finally {
      setBusy(null);
    }
  };
  return (
    <div className="min-w-0 space-y-3" data-testid="knowledge-mac-sources">
      <div>
        <h3 className="text-ui-lg font-semibold text-foreground">Mac sources</h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          Let knowledge search include Notes, your Mail inbox or Calendar on this Mac, each with its own enrolment. Orvlet
          reads them with the permission of the matching connector in Settings → Connectors and keeps a snapshot index in its
          data folder. Removing a source, or turning its connector off, deletes that index; its passages are never returned
          again. Results show each passage's source and date.
        </p>
      </div>
      {listing.available ? null : (
        <div className="text-ui-base text-foreground-subtle" data-testid="knowledge-mac-sources-unavailable">
          {listing.unavailableReason}
        </div>
      )}
      {listing.sources.length > 0 ? (
        <SettingsGroupCard>
          {listing.sources.map((source) => (
            <SettingsRow
              key={source.kind}
              label={source.label}
              description={
                <span data-testid={`knowledge-mac-source-${source.kind}-state`} data-state={source.state}>
                  {stateText(source)}
                </span>
              }
              control={
                <div className="flex gap-2">
                  {source.enrolled ? (
                    <>
                      <Button
                        type="button"
                        variant="outline"
                        data-testid={`knowledge-mac-source-${source.kind}-refresh`}
                        disabled={busy !== null || !source.connectorEnabled || source.state === "refreshing" || source.state === "queued"}
                        onClick={() => void act(source.kind, "refresh")}
                      >
                        Refresh
                      </Button>
                      <Button type="button" variant="outline" data-testid={`knowledge-mac-source-${source.kind}-remove`} disabled={busy !== null} onClick={() => void act(source.kind, "revoke")}>
                        Remove
                      </Button>
                    </>
                  ) : (
                    <Button
                      type="button"
                      data-testid={`knowledge-mac-source-${source.kind}-enroll`}
                      disabled={busy !== null || !source.connectorEnabled || !listing.available}
                      onClick={() => void act(source.kind, "enroll")}
                    >
                      Enroll
                    </Button>
                  )}
                </div>
              }
            />
          ))}
        </SettingsGroupCard>
      ) : null}
    </div>
  );
}
