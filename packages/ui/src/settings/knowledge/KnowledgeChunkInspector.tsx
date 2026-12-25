import { useState } from "react";
import {
  formatKnowledgeLocation,
  KNOWLEDGE_INSPECTION_PAGE_SIZE,
  type KnowledgeWorkspaceRef,
} from "@orvlet/shared";
import type { IKnowledgeService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useKnowledgeInspection } from "./useKnowledgeInspection.js";
import { KnowledgeRelationshipGraph } from "./KnowledgeRelationshipGraph.js";
import { KnowledgeCitationVerifierPanel } from "./KnowledgeCitationVerifierPanel.js";

const KIND_LABELS: Record<"text" | "pdf" | "office" | "image" | "zim", string> = {
  text: "Text",
  pdf: "PDF",
  office: "Office document",
  image: "Image (OCR)",
  zim: "ZIM archive",
};

export function KnowledgeChunkInspector({
  service,
  collectionId,
  name,
  workspace,
  onClose,
}: {
  service: IKnowledgeService;
  collectionId: string;
  name: string;
  workspace: KnowledgeWorkspaceRef | null;
  onClose(): void;
}) {
  const { page, reply, error, busy, navigate, refresh } = useKnowledgeInspection(
    service,
    collectionId,
    workspace,
  );
  const [filter, setFilter] = useState("");
  const [verifyingCitations, setVerifyingCitations] = useState(false);
  const paged =
    !verifyingCitations &&
    (reply?.status === "files" || reply?.status === "chunks" || reply?.status === "relationships")
      ? reply
      : null;
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
    >
      <DialogContent
        className="flex max-h-[85vh] max-w-4xl flex-col"
        data-testid="knowledge-inspector"
      >
        <DialogHeader>
          <DialogTitle>Passages in {name}</DialogTitle>
          <DialogDescription>
            Read-only indexed snapshot. Source files may have changed since indexing. Repeated line
            numbers can mean overlap or a split long line.
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-2">
          <div className="flex gap-1" aria-label="Knowledge inspection view">
            <Button
              variant={!verifyingCitations && page.view !== "relationships" ? "secondary" : "outline"}
              size="sm"
              aria-pressed={!verifyingCitations && page.view !== "relationships"}
              disabled={busy || reply?.status === "stale"}
              onClick={() => {
                setVerifyingCitations(false);
                navigate({ ...page, offset: 0, view: "passages" });
              }}
            >
              Passages
            </Button>
            <Button
              variant={!verifyingCitations && page.view === "relationships" ? "secondary" : "outline"}
              size="sm"
              aria-pressed={!verifyingCitations && page.view === "relationships"}
              disabled={busy || reply?.status === "stale"}
              onClick={() => {
                setVerifyingCitations(false);
                navigate({ ...page, offset: 0, view: "relationships" });
              }}
            >
              Relationships
            </Button>
            {service.verifyCitations ? (
              <Button
                variant={verifyingCitations ? "secondary" : "outline"}
                size="sm"
                aria-pressed={verifyingCitations}
                data-testid="knowledge-inspector-verify-tab"
                onClick={() => setVerifyingCitations(true)}
              >
                Verify citations
              </Button>
            ) : null}
          </div>
          {page.filePath ? (
            <Button
              variant="outline"
              size="sm"
              onClick={() => navigate({ offset: 0, view: page.view })}
              disabled={busy || reply?.status === "stale"}
            >
              Back to files
            </Button>
          ) : null}
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setFilter("");
              refresh();
            }}
          >
            Refresh index view
          </Button>
          {!page.filePath ? (
            <form
              className="flex min-w-0 flex-1 gap-2"
              onSubmit={(event) => {
                event.preventDefault();
                navigate({ offset: 0, filter, view: page.view });
              }}
            >
              <Input
                aria-label="Filter indexed files"
                placeholder="Filter paths"
                maxLength={256}
                value={filter}
                onChange={(event) => setFilter(event.currentTarget.value)}
              />
              <Button type="submit" size="sm" disabled={busy || reply?.status === "stale"}>
                Filter
              </Button>
            </form>
          ) : null}
        </div>
        <div role="status" className="text-ui-sm text-foreground-subtle">
          {busy ? "Loading indexed passages…" : null}
          {reply?.status === "not-indexed"
            ? "No completed index yet. Add sources or reindex the collection first."
            : null}
          {reply?.status === "stale"
            ? "The collection or index changed. Refresh the index view to continue."
            : null}
          {paged && paged.status !== "relationships"
            ? `Indexed ${new Date(paged.indexedAt).toLocaleString("en-US")} · Chunking version ${paged.chunkingVersion}`
            : null}
        </div>
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {error}
          </p>
        ) : null}
        <div
          className="min-h-0 flex-1 space-y-3 overflow-auto"
          aria-label="Indexed content"
          tabIndex={0}
        >
          {verifyingCitations ? (
            <KnowledgeCitationVerifierPanel service={service} collectionId={collectionId} />
          ) : null}
          {!verifyingCitations && reply?.status === "relationships" ? (
            <KnowledgeRelationshipGraph
              snapshot={reply}
              busy={busy}
              onFile={(path) => navigate({ filePath: path, offset: 0, view: "relationships" })}
              onPassage={(path, ordinal) =>
                navigate({ filePath: path, offset: ordinal - 1, view: "passages" })
              }
            />
          ) : null}
          {!verifyingCitations && reply?.status === "files" ? (
            reply.total === 0 ? (
              <p className="text-ui-base text-foreground-subtle">
                No indexed files match this view.
              </p>
            ) : (
              <ul className="space-y-2">
                {reply.files.map((file) => (
                  <li key={file.path} className="rounded-lg border border-border p-3">
                    <Button
                      variant="link"
                      className="h-auto max-w-full justify-start whitespace-normal break-all px-0 text-left font-mono"
                      onClick={() => navigate({ filePath: file.path, offset: 0 })}
                    >
                      {file.path}
                    </Button>
                    <p className="text-ui-sm text-foreground-subtle">
                      {KIND_LABELS[file.kind]} · {file.chunks} passages
                      {file.pageCount === undefined ? "" : ` · ${file.pageCount} pages`}
                    </p>
                  </li>
                ))}
              </ul>
            )
          ) : null}
          {!verifyingCitations && reply?.status === "chunks" ? (
            <>
              <div className="space-y-1 text-ui-sm text-foreground-subtle">
                <p className="break-all font-mono text-foreground">{reply.file.path}</p>
                <p className="break-all">
                  Indexed SHA-256: <span className="font-mono">{reply.file.sha256}</span>
                </p>
                <p>
                  {reply.file.kind === "pdf"
                    ? `PDF · ${reply.file.pageCount ?? 0} pages · ${reply.file.ocrPages ?? 0} OCR pages`
                    : reply.file.kind === "image"
                      ? "Image · text recognized on this Mac"
                      : reply.file.kind === "office"
                        ? "Office document · extracted text"
                        : reply.file.kind === "zim"
                          ? "ZIM archive · offline extracted articles"
                          : "Text source"}
                </p>
              </div>
              {reply.total === 0 ? (
                <p className="text-ui-base text-foreground-subtle">
                  This indexed file has no passages.
                </p>
              ) : null}
              {reply.chunks.map((chunk) => (
                <article
                  key={chunk.ordinal}
                  className="rounded-lg border border-border p-3"
                  aria-label={`Passage ${chunk.ordinal}`}
                >
                  <h3 className="text-ui-base font-medium">
                    Passage {chunk.ordinal} · {formatKnowledgeLocation(chunk)}
                  </h3>
                  {chunk.heading ? (
                    <p className="text-ui-sm text-foreground-subtle">Heading: {chunk.heading}</p>
                  ) : null}
                  <pre
                    className="mt-2 whitespace-pre-wrap break-words font-mono text-ui-sm"
                    data-testid="knowledge-chunk-text"
                  >
                    {chunk.text}
                  </pre>
                </article>
              ))}
            </>
          ) : null}
        </div>
        {paged ? (
          <div className="flex items-center justify-between gap-3">
            <p className="text-ui-sm text-foreground-subtle">
              {paged.total === 0
                ? "0 items"
                : `${paged.offset + 1}–${Math.min(paged.offset + KNOWLEDGE_INSPECTION_PAGE_SIZE, paged.total)} of ${paged.total}`}
            </p>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={busy || paged.offset === 0}
                onClick={() =>
                  navigate({
                    ...page,
                    offset: Math.max(0, paged.offset - KNOWLEDGE_INSPECTION_PAGE_SIZE),
                  })
                }
              >
                Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={busy || paged.nextOffset === null}
                onClick={() => navigate({ ...page, offset: paged.nextOffset ?? 0 })}
              >
                Next
              </Button>
            </div>
          </div>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
