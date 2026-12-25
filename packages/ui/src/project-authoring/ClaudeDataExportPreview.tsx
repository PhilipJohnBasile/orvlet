import { useState } from "react";
import type {
  ClaudeExportInspection,
  ClaudeExportCommitResult,
} from "@orvlet/shared/claude-data-export";
import { Button } from "@/components/ui/button.js";

export function ClaudeDataExportPreview({
  inspection,
  results,
  busy,
  onImport,
  onOpen,
}: {
  inspection: ClaudeExportInspection;
  results: ClaudeExportCommitResult["results"];
  busy: boolean;
  onImport: (entryIds: string[]) => void;
  onOpen: (taskId: string) => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [page, setPage] = useState(0);
  const compatible = inspection.rows.filter((row) => !row.error);
  const pages = Math.ceil(inspection.rows.length / 50);
  return (
    <section className="flex flex-col gap-2 text-ui-base" data-testid="claude-export-preview">
      <p>
        {compatible.length} compatible conversation branches ·{" "}
        {inspection.rows.length - compatible.length} unavailable
      </p>
      <p className="break-all text-ui-xs text-foreground-subtle">
        Archive SHA-256: {inspection.sha256}
      </p>
      <p className="text-foreground-subtle">
        Choose branches to import. Text is a historical record; nothing runs. Tools and original
        attachments are not restored.
      </p>
      <div className="flex gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() => setSelected(new Set(compatible.map((row) => row.id)))}
          data-testid="claude-export-select-all"
        >
          Select all compatible
        </Button>
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => setSelected(new Set())}>
          Clear selection
        </Button>
      </div>
      <div className="max-h-64 overflow-y-auto rounded-md border border-border p-2">
        {inspection.rows.slice(page * 50, (page + 1) * 50).map((row) => {
          const result = results.find((item) => item.entryId === row.id);
          return (
            <div
              className="border-b border-border py-2 last:border-b-0"
              key={row.id}
              data-testid="claude-export-row"
            >
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={selected.has(row.id)}
                  disabled={busy || Boolean(row.error)}
                  aria-label={`Import ${row.title}`}
                  onChange={(event) =>
                    setSelected((previous) => {
                      const next = new Set(previous);
                      if (event.target.checked) next.add(row.id);
                      else next.delete(row.id);
                      return next;
                    })
                  }
                />
                <span>
                  {row.title} · {row.messages} messages
                </span>
              </label>
              {row.error ? (
                <p className="text-destructive">Unavailable: {row.error}</p>
              ) : (
                <details>
                  <summary>Text excerpt and import notes</summary>
                  <pre
                    className="whitespace-pre-wrap break-words font-sans text-ui-base"
                    data-testid="claude-export-excerpt"
                  >
                    {row.excerpt}
                  </pre>
                  <p className="text-foreground-subtle">
                    Excerpt: first 256 characters, after redaction.
                  </p>
                  {row.warnings.map((warning) => (
                    <p className="text-warning" key={warning}>
                      {warning}
                    </p>
                  ))}
                </details>
              )}
              {result?.error ? <p className="text-destructive">{result.error}</p> : null}
              {result?.taskId ? (
                <div className="flex items-center gap-2" data-testid="claude-export-created">
                  <span>Imported. Nothing was run.</span>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => onOpen(result.taskId!)}
                  >
                    Open task
                  </Button>
                </div>
              ) : null}
            </div>
          );
        })}
      </div>
      {pages > 1 ? (
        <div className="flex items-center gap-2">
          <Button size="sm" variant="ghost" disabled={page === 0} onClick={() => setPage(page - 1)}>
            Previous
          </Button>
          <span>
            Page {page + 1} of {pages}
          </span>
          <Button
            size="sm"
            variant="ghost"
            disabled={page + 1 === pages}
            onClick={() => setPage(page + 1)}
          >
            Next
          </Button>
        </div>
      ) : null}
      <Button
        disabled={busy || !selected.size}
        onClick={() => onImport([...selected])}
        data-testid="claude-export-import"
      >
        Import selected ({selected.size})
      </Button>
    </section>
  );
}
