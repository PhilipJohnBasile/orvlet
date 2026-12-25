import type { ContextDocumentManifest } from "@orvlet/shared/last-model-request";

export function RequestDocuments({ documents }: { documents?: ContextDocumentManifest }) {
  if (!documents) return <p className="text-ui-sm text-foreground-subtle" data-request-documents-unavailable="">Document receipts were not captured by this agent.</p>;
  return (
    <section className="space-y-2" aria-label="Documents in this request" data-request-documents="">
      <h3 className="text-ui-base font-medium">Documents in this request</h3>
      <p className="text-ui-sm text-foreground-subtle">Included means exact loaded text matched this provider request. Revisions describe observed bytes and rendered slices; files are not read again.</p>
      {documents.entries.length === 0 ? <p className="text-ui-sm text-foreground-subtle">No document sources were observed.</p> : null}
      <ul className="max-h-64 space-y-2 overflow-auto">
        {documents.entries.map((entry, index) => (
          <li key={`${entry.sourcePath}:${index}`} className="rounded-md border border-border p-2 text-ui-sm" data-request-document-state={entry.state}>
            <p className="break-all font-mono">{entry.sourcePath}</p>
            <p className="capitalize">{entry.state} · {entry.activation}</p>
            <p className="text-foreground-subtle">{entry.activationReason}</p>
            <p className="text-foreground-subtle">{entry.reason}</p>
            {entry.observedRevision ? <p className="break-all font-mono">Observed source: {entry.observedRevision}</p> : null}
            {entry.sliceRevision ? <p className="break-all font-mono">Rendered slice: {entry.sliceRevision}</p> : null}
          </li>
        ))}
      </ul>
      {documents.omitted > 0 ? <p className="text-ui-sm text-foreground-subtle">{documents.omitted} document observations omitted by the receipt limit.</p> : null}
    </section>
  );
}
