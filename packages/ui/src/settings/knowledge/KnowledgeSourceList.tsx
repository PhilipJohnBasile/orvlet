import { X } from "lucide-react";
import type { IKnowledgeService } from "@orvlet/services";
import type {
  KnowledgeCollectionView,
  KnowledgeEmbeddingView,
  KnowledgeSourceView,
  KnowledgeWorkspaceRef,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { KnowledgeWatchEmbeddingControl } from "./KnowledgeWatchEmbeddingControl.js";

function watchText(source: KnowledgeSourceView): string {
  const status = source.watchStatus;
  if (!source.watch) return "Manual refresh";
  switch (status?.state) {
    case "watching":
      return status.remoteOwner ? "Watched in another window" : "Watching for changes";
    case "pending":
      return `${status.remoteOwner ? "Changes pending in another window" : "Changes pending"}; indexed snapshot may be stale`;
    case "other-window":
      return "Watched in another window";
    case "error":
      return `Watch error${status.remoteOwner ? " in another window" : ""}: ${status.error ?? "Unavailable"}`;
    default:
      return status?.remoteOwner ? "Starting watch in another window…" : "Starting watch…";
  }
}

export function KnowledgeSourceList({
  collection,
  service,
  workspace,
  embedding,
  busy,
  run,
}: {
  collection: KnowledgeCollectionView;
  service: IKnowledgeService;
  workspace: KnowledgeWorkspaceRef | null;
  embedding?: KnowledgeEmbeddingView;
  busy: boolean;
  run: (operation: () => Promise<unknown>, failure: string) => Promise<void>;
}) {
  return (
    <div className="space-y-2">
      <ul className="space-y-2">
        {collection.sources.map((source) => (
          <li key={source.path} className="space-y-1" data-testid="knowledge-source">
            <div className="flex min-w-0 items-center gap-2">
              <span
                className={`min-w-0 flex-1 truncate font-mono text-ui-sm ${source.exists ? "text-foreground" : "text-foreground-subtlest line-through"}`}
                title={source.path}
              >
                {source.path}
              </span>
              <span className="shrink-0 text-ui-xs text-foreground-subtlest">
                {source.exists ? (source.kind === "folder" ? "Folder" : "File") : "Missing"}
              </span>
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={busy}
                aria-label={`${source.watch ? "Pause watching" : "Watch"} ${source.path}`}
                onClick={() =>
                  void run(
                    () =>
                      service.setSourceWatch({
                        workspace,
                        id: collection.id,
                        path: source.path,
                        enabled: !source.watch,
                      }),
                    "Could not change watching",
                  )
                }
              >
                {source.watch ? "Pause watching" : "Watch"}
              </Button>
              {source.watch && source.watchStatus?.state === "error" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  aria-label={`Retry watch ${source.path}`}
                  onClick={() =>
                    void run(
                      () =>
                        service.setSourceWatch({
                          workspace,
                          id: collection.id,
                          path: source.path,
                          enabled: true,
                        }),
                      "Could not retry watching",
                    )
                  }
                >
                  Retry watch
                </Button>
              ) : null}
              {source.watch && collection.state === "failed" ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () =>
                        service.setSourceWatch({
                          workspace,
                          id: collection.id,
                          path: source.path,
                          enabled: true,
                        }),
                      "Could not retry refresh",
                    )
                  }
                >
                  Retry refresh
                </Button>
              ) : null}
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label={`Remove ${source.path}`}
                disabled={busy}
                onClick={() =>
                  void run(
                    () => service.removeSource({ id: collection.id, path: source.path }),
                    "Could not remove the source",
                  )
                }
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
            {source.lastRefreshedAt ? (
              <div className="text-ui-xs text-foreground-subtle">
                Last successful source refresh:{" "}
                {new Date(source.lastRefreshedAt).toLocaleString("en-US")}
              </div>
            ) : null}
            {source.watch ? (
              <KnowledgeWatchEmbeddingControl
                source={source}
                embedding={embedding}
                service={service}
                collectionId={collection.id}
                workspace={workspace}
                busy={busy}
                run={run}
              />
            ) : null}
            <div
              className={`text-ui-xs ${source.watchStatus?.state === "error" ? "text-warning" : "text-foreground-subtle"}`}
              role="status"
            >
              {watchText(source)}
              {source.watchStatus?.lastEventAt
                ? ` · Change observed ${new Date(source.watchStatus.lastEventAt).toLocaleTimeString("en-US")}`
                : ""}
            </div>
          </li>
        ))}
      </ul>
      {collection.sources.some((source) => source.watch) ? (
        <p className="text-ui-xs text-foreground-subtle">
          Automatic refresh updates the keyword index only unless you separately authorize automatic
          embeddings for a source. Use Reindex to update embeddings for all sources. Watching runs
          while Orvlet is open.
        </p>
      ) : null}
    </div>
  );
}
