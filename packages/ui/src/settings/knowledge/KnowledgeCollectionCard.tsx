// One knowledge collection in Settings → Knowledge (specs/knowledge-collections.md): its sources,
// index state and progress, skipped files and actions. Every change is a request to the Local Host.
import { useId, useState } from "react";
import { FilePlus2, FolderPlus, LinkIcon, RefreshCw, Trash2 } from "lucide-react";
import type { KnowledgeCollectionView, KnowledgeEmbeddingView, KnowledgeWorkspaceRef } from "@orvlet/shared";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Progress } from "@/components/ui/progress.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { buildScopedRagMcpCommand } from "@orvlet/shared/knowledge-rag-mcp";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { IKnowledgeService } from "@orvlet/services";
import { errorText } from "@/settings/knowledge/useKnowledgeCollections.js";
import { KnowledgeChunkInspector } from "./KnowledgeChunkInspector.js";
import { KnowledgeLinkImportDialog } from "./KnowledgeLinkImportDialog.js";
import { KnowledgeSourceList } from "./KnowledgeSourceList.js";

const DATE_FORMAT = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

function statusText(collection: KnowledgeCollectionView): string {
  switch (collection.state) {
    case "queued":
      return "Waiting to index…";
    case "indexing": {
      const progress = collection.progress;
      return progress && progress.totalFiles > 0
        ? `Indexing ${progress.processedFiles.toLocaleString()} of ${progress.totalFiles.toLocaleString()} files…`
        : "Looking for files…";
    }
    case "failed":
      return `Failed: ${collection.error ?? "unknown error"}`;
    case "indexed":
      return collection.lastIndexedAt ? `Indexed snapshot updated ${DATE_FORMAT.format(collection.lastIndexedAt)}` : "Indexed";
    default:
      return "Not indexed yet. Add a folder or files.";
  }
}

function countText(count: number, one: string, other: string): string {
  return `${count.toLocaleString()} ${count === 1 ? one : other}`;
}

function statsText(collection: KnowledgeCollectionView): string {
  const { stats } = collection;
  const parts = [
    countText(stats.files, "file", "files"),
    countText(stats.chunks, "passage", "passages"),
    ...(stats.pdfPages > 0 ? [`${countText(stats.pdfPages, "PDF page", "PDF pages")}${stats.ocrPages > 0 ? ` (${stats.ocrPages} recognized with OCR)` : ""}`] : []),
    ...(stats.embeddedChunks > 0 ? [`${stats.embeddedChunks.toLocaleString()} with embeddings`] : []),
    ...(stats.skipped > 0 ? [`${stats.skipped.toLocaleString()} skipped`] : []),
  ];
  return parts.join(" · ");
}

export function KnowledgeCollectionCard({
  collection,
  service,
  workspace = null,
  embedding,
  highlighted = false,
}: {
  collection: KnowledgeCollectionView;
  service: IKnowledgeService;
  workspace?: KnowledgeWorkspaceRef | null;
  embedding?: KnowledgeEmbeddingView;
  highlighted?: boolean;
}) {
  const platform = usePlatform();
  const [pathDraft, setPathDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showSkipped, setShowSkipped] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [importingLinks, setImportingLinks] = useState(false);
  const skippedListId = useId();

  const run = async (operation: () => Promise<unknown>, failure: string) => {
    setBusy(true);
    try {
      await operation();
    } catch (error) {
      toast(`${failure}: ${errorText(error)}`, { variant: "warning" });
    } finally {
      setBusy(false);
    }
  };

  const addPaths = (paths: string[]) =>
    paths.length > 0
      ? run(() => service.addSources({ id: collection.id, paths }), "Could not add the source")
      : Promise.resolve();

  const pickFolder = async () => {
    try {
      const folder = await platform.selectDirectory();
      if (folder) await addPaths([folder]);
    } catch (error) {
      toast(`Could not open the folder picker: ${errorText(error)}`, { variant: "warning" });
    }
  };

  const pickFiles = async () => {
    try {
      const files = platform.selectFiles ? await platform.selectFiles() : [await platform.selectFile()].filter((file): file is string => Boolean(file));
      await addPaths(files);
    } catch (error) {
      toast(`Could not open the file picker: ${errorText(error)}`, { variant: "warning" });
    }
  };

  const working = collection.state === "indexing" || collection.state === "queued";
  const progress = collection.progress;
  const percent = progress && progress.totalFiles > 0 ? (progress.processedFiles / progress.totalFiles) * 100 : 0;

  return (
    <section
      className={`space-y-3 border-t border-border px-4 py-3 first:border-t-0${highlighted ? " ring-2 ring-inset ring-ring/60" : ""}`}
      aria-label={`Knowledge collection ${collection.name}`}
      data-testid="knowledge-collection"
      data-knowledge-collection-id={collection.id}
    >
      <div className="flex min-w-0 items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-ui-base font-medium text-foreground">{collection.name}</span>
            <span className="shrink-0 rounded-md bg-surface px-1.5 py-0.5 text-ui-xs text-foreground-subtle">
              {collection.scope === "global" ? "All projects" : "This project"}
            </span>
          </div>
          {collection.description ? (
            <div className="mt-1 text-ui-sm text-foreground-subtle">{collection.description}</div>
          ) : null}
        </div>
        <div className="flex shrink-0 gap-1">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={busy || collection.sources.length === 0}
            aria-label={`Reindex ${collection.name}`}
            onClick={() => void run(() => service.reindex({ id: collection.id }), "Could not start indexing")}
          >
            <RefreshCw className="size-3.5" aria-hidden="true" />
            Reindex
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Delete ${collection.name}`}
            disabled={busy}
            onClick={() => setConfirmDelete(true)}
          >
            <Trash2 className="size-4" aria-hidden="true" />
          </Button>
        </div>
      </div>

      <div className="space-y-1">
        <div
          className={collection.state === "failed" ? "text-ui-sm text-destructive" : "text-ui-sm text-foreground-subtle"}
          data-testid="knowledge-collection-status"
          role="status"
        >
          {statusText(collection)}
        </div>
        {working ? <Progress value={percent} aria-label="Indexing progress" /> : null}
        <div className="text-ui-sm text-foreground-subtlest">{statsText(collection)}</div>
        {collection.embeddingError ? (
          <div className="text-ui-sm text-warning">Embeddings failed: {collection.embeddingError}</div>
        ) : null}
        {collection.limitReached ? (
          <div className="text-ui-sm text-warning">The collection limit was reached; some files were not indexed.</div>
        ) : null}
      </div>

      <KnowledgeSourceList collection={collection} service={service} workspace={workspace} embedding={embedding} busy={busy} run={run} />

      <div className="flex flex-wrap items-center gap-2">
        {platform.canSelectFilePath !== false ? (
          <>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void pickFolder()}>
              <FolderPlus className="size-3.5" aria-hidden="true" />
              Add folder…
            </Button>
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void pickFiles()}>
              <FilePlus2 className="size-3.5" aria-hidden="true" />
              Add files…
            </Button>
          </>
        ) : null}
        <Button type="button" variant="outline" size="sm" disabled={busy} data-testid="knowledge-import-links" onClick={() => setImportingLinks(true)}>
          <LinkIcon className="size-3.5" aria-hidden="true" />
          Import links…
        </Button>
        <Input
          value={pathDraft}
          placeholder="/full/path/to/folder or file"
          aria-label={`Add a path to ${collection.name}`}
          className="min-w-48 flex-1 font-mono"
          onChange={(event) => setPathDraft(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && pathDraft.trim()) {
              void addPaths([pathDraft.trim()]).then(() => setPathDraft(""));
            }
          }}
        />
        <Button
          type="button"
          size="sm"
          disabled={busy || !pathDraft.trim()}
          aria-label={`Add path to ${collection.name}`}
          onClick={() => void addPaths([pathDraft.trim()]).then(() => setPathDraft(""))}
        >
          Add
        </Button>
      </div>

      {collection.skipped.length > 0 ? (
        <div>
          <Button
            type="button"
            variant="link"
            size="sm"
            className="h-auto px-0"
            aria-expanded={showSkipped}
            aria-controls={skippedListId}
            onClick={() => setShowSkipped((shown) => !shown)}
          >
            {showSkipped ? "Hide skipped files" : `Show skipped files (${collection.stats.skipped.toLocaleString()})`}
          </Button>
          {showSkipped ? (
            <ul
              id={skippedListId}
              className="mt-1 max-h-48 space-y-0.5 overflow-auto rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
              tabIndex={0}
              aria-label={`Skipped files of ${collection.name}`}
            >
              {collection.skipped.map((entry) => (
                <li key={`${entry.path}:${entry.reason}`} className="flex min-w-0 gap-2 text-ui-sm">
                  <span className="min-w-0 flex-1 truncate font-mono text-foreground-subtle" title={entry.path}>
                    {entry.path}
                  </span>
                  <span className="shrink-0 text-foreground-subtlest">{entry.reason}</span>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
      ) : null}

      <div className="space-y-1.5 rounded-lg border border-border bg-surface px-3 py-2">
        <label className="flex items-center justify-between gap-3 text-ui-sm text-foreground">
          <span>Expose as scoped RAG MCP</span>
          <Switch
            size="sm"
            checked={collection.exposeAsScopedMcp === true}
            disabled={busy}
            aria-label={`Expose ${collection.name} as scoped RAG MCP`}
            data-testid="knowledge-scoped-mcp-toggle"
            onCheckedChange={(checked) =>
              void run(
                () => service.updateCollection({ id: collection.id, exposeAsScopedMcp: checked }),
                "Could not update scoped RAG MCP setting",
              )
            }
          />
        </label>
        {collection.exposeAsScopedMcp ? (
          <code
            className="block truncate font-mono text-ui-xs text-foreground-subtle"
            data-testid="knowledge-scoped-mcp-command"
          >
            {buildScopedRagMcpCommand(collection.id)}
          </code>
        ) : null}
      </div>

      <Button variant="outline" size="sm" onClick={() => setInspecting(true)}>Inspect passages</Button>
      {inspecting ? <KnowledgeChunkInspector
        key={`${collection.id}:${workspace?.workspaceIdentity ?? ""}:${workspace?.workspacePath ?? ""}:${workspace?.remoteSessionId ?? ""}`}
        service={service} collectionId={collection.id} name={collection.name} workspace={workspace} onClose={() => setInspecting(false)}
      /> : null}
      {importingLinks ? (
        <KnowledgeLinkImportDialog
          open
          onOpenChange={setImportingLinks}
          collectionId={collection.id}
          collectionName={collection.name}
          service={service}
        />
      ) : null}
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Delete “{collection.name}”?</AlertDialogTitle>
            <AlertDialogDescription>
              Its index is removed from Orvlet’s data folder. Your files are not touched.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction
              disabled={busy}
              onClick={(event) => {
                event.preventDefault();
                void run(() => service.deleteCollection({ id: collection.id }), "Could not delete the collection").then(() =>
                  setConfirmDelete(false),
                );
              }}
            >
              Delete
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}
