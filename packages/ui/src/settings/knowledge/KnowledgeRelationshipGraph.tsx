// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
import { formatKnowledgeLocation, type KnowledgeRelationshipsResponse } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";

export function KnowledgeRelationshipGraph({
  snapshot,
  onFile,
  onPassage,
  busy,
}: {
  snapshot: KnowledgeRelationshipsResponse;
  onFile(path: string): void;
  onPassage(path: string, ordinal: number): void;
  busy: boolean;
}) {
  const files = snapshot.file ? [snapshot.file] : snapshot.files;
  return (
    <section
      className="space-y-4"
      aria-label="Recorded knowledge relationships"
      data-testid="knowledge-relationships"
    >
      <div className="rounded-lg border border-border p-3">
        <p className="text-ui-base font-medium">
          {snapshot.scope === "global" ? "Global knowledge" : "Project knowledge"} →{" "}
          {snapshot.collectionName}
        </p>
        {snapshot.workspaceKey ? (
          <p className="break-all font-mono text-ui-sm text-foreground-subtle">
            Project: {snapshot.workspaceKey}
          </p>
        ) : null}
        <p className="mt-1 text-ui-sm text-foreground-subtle">
          Recorded membership and document order. File lists below describe this page.
        </p>
      </div>
      <ul className="space-y-3" aria-label="Source and file membership">
        {snapshot.sources
          .filter((source) => !snapshot.file || snapshot.file.sourceIds.includes(source.id))
          .map((source) => (
            <li key={source.id} className="border-l-2 border-border pl-3">
              <p className="break-all font-mono text-ui-sm font-medium">
                {source.kind === "folder" ? "Folder root" : "File source"}: {source.path}
              </p>
              <p className="text-ui-sm text-foreground-subtle">
                {source.files} indexed files · {source.chunks} passages in the snapshot
              </p>
              <ul className="mt-2 space-y-2 pl-3">
                {files
                  .filter((file) => file.sourceIds.includes(source.id))
                  .map((file) => (
                    <li key={file.path} className="border-l border-border pl-3">
                      <Button
                        variant="link"
                        className="h-auto max-w-full whitespace-normal break-all px-0 text-left font-mono"
                        disabled={busy}
                        onClick={() => onFile(file.path)}
                      >
                        {file.path}
                      </Button>
                      <p className="text-ui-sm text-foreground-subtle">
                        {file.chunks} ordered passages · {file.kind.toUpperCase()} · indexed hash{" "}
                        {file.sha256.slice(0, 12)}
                      </p>
                    </li>
                  ))}
                {!files.some((file) => file.sourceIds.includes(source.id)) ? (
                  <li className="text-ui-sm text-foreground-subtle">
                    No files from this root on the current page.
                  </li>
                ) : null}
              </ul>
            </li>
          ))}
      </ul>
      {snapshot.file ? (
        <div className="space-y-2" aria-label="Document order">
          <p className="break-all text-ui-sm font-medium">
            Ordered passages in {snapshot.file.path}
          </p>
          {snapshot.chunks.length === 0 ? (
            <p className="text-ui-sm text-foreground-subtle">This indexed file has no passages.</p>
          ) : null}
          {snapshot.chunks.map((chunk) => (
            <article
              key={chunk.ordinal}
              className="rounded-lg border border-border p-3"
              aria-label={`Relationship passage ${chunk.ordinal}`}
            >
              <div className="flex flex-wrap items-center gap-2">
                {chunk.previousOrdinal ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => onPassage(snapshot.file!.path, chunk.previousOrdinal!)}
                  >
                    ← Passage {chunk.previousOrdinal}
                  </Button>
                ) : (
                  <span className="text-ui-sm text-foreground-subtle">Start</span>
                )}
                <Button
                  variant="link"
                  className="h-auto whitespace-normal px-1"
                  disabled={busy}
                  onClick={() => onPassage(snapshot.file!.path, chunk.ordinal)}
                >
                  Open passage {chunk.ordinal} · {formatKnowledgeLocation(chunk)}
                </Button>
                {chunk.nextOrdinal ? (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={busy}
                    onClick={() => onPassage(snapshot.file!.path, chunk.nextOrdinal!)}
                  >
                    Passage {chunk.nextOrdinal} →
                  </Button>
                ) : (
                  <span className="text-ui-sm text-foreground-subtle">End</span>
                )}
              </div>
              {chunk.heading ? (
                <p className="text-ui-sm text-foreground-subtle">Heading: {chunk.heading}</p>
              ) : null}
            </article>
          ))}
        </div>
      ) : snapshot.total === 0 ? (
        <p className="text-ui-base text-foreground-subtle">No indexed files match this view.</p>
      ) : null}
      <section
        className="space-y-2 rounded-lg border border-border p-3"
        aria-label="Indexing timeline"
      >
        <h3 className="text-ui-base font-medium">Indexing timeline</h3>
        <p className="text-ui-sm text-foreground-subtle">
          Snapshot completion and recorded source refreshes; these dates do not describe when source
          files were created or modified.
        </p>
        {snapshot.timeline.length ? (
          <ol className="space-y-2 border-l border-border pl-3">
            {snapshot.timeline.map((event) => (
              <li key={`${event.kind}:${event.sourceId ?? ""}`}>
                <time
                  className="text-ui-sm font-medium"
                  dateTime={new Date(event.at).toISOString()}
                >
                  {new Date(event.at).toLocaleString("en-US")}
                </time>
                <p className="break-all text-ui-sm">
                  {event.kind === "snapshot"
                    ? "Collection snapshot completed"
                    : `Source refreshed: ${snapshot.sources.find((source) => source.id === event.sourceId)?.path ?? "Unknown source"}`}
                </p>
                <p className="text-ui-sm text-foreground-subtle">
                  {event.files} hash-backed files · {event.chunks} passages
                </p>
              </li>
            ))}
          </ol>
        ) : (
          <p className="text-ui-sm text-foreground-subtle">
            No recorded indexing dates for this snapshot.
          </p>
        )}
        <p className="text-ui-sm text-foreground-subtle">
          Undated snapshot files: {snapshot.undatedFiles} · Undated source refreshes:{" "}
          {snapshot.undatedSources} · Roots without indexed files: {snapshot.unindexedSources}
        </p>
      </section>
    </section>
  );
}
