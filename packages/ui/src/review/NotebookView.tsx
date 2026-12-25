// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Jupyter notebook viewer for element feedback (specs/notebook-viewer.md): markdown cells, code cells
// and their sanitized outputs, a comment button per cell id, and a cell-by-cell diff against the
// version first loaded in this pane (after Refresh).
import { useMemo, useState, type ReactNode } from "react";
import { parseNotebook, buildNotebookCellTarget, diffNotebooks, sanitizeNotebookHtml, type ElementSnapshot, type ElementTarget, type NotebookModel } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { MessageResponse } from "@/components/ai-elements/message.js";
import type { ElementComment } from "@/lib/elementFeedback.js";

type SnapshotCells = NonNullable<ElementSnapshot["notebook"]>;

const toModel = (notebook: SnapshotCells): NotebookModel => ({ language: notebook.language, cells: notebook.cells.map((cell) => ({ ...cell })) });

function Output({ output }: { output: SnapshotCells["cells"][number]["outputs"][number] }) {
  switch (output.type) {
    case "text":
    case "json":
      return <pre className="overflow-auto whitespace-pre-wrap rounded bg-surface-hover px-2 py-1 font-mono text-ui-sm">{output.text}</pre>;
    case "image":
      return <img alt="Notebook output" className="max-w-full" src={`data:${output.mediaType};base64,${output.base64}`} />;
    case "svg":
      // An <img> never runs script, so SVG output stays inert.
      return <img alt="Notebook output" className="max-w-full" src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(output.source)}`} />;
    case "html":
      return <div className="overflow-auto text-ui-sm" dangerouslySetInnerHTML={{ __html: sanitizeNotebookHtml(output.html) }} />;
  }
}

const CHANGE_LABEL = { added: "Added", source: "Source changed", outputs: "Outputs changed", unchanged: "", removed: "" } as const;

export function NotebookElements({
  snapshot,
  notebook = snapshot?.notebook,
  baseline,
  comments,
  onChoose,
}: {
  snapshot?: ElementSnapshot;
  notebook?: NotebookModel;
  baseline?: ElementSnapshot | null;
  comments: readonly ElementComment[];
  onChoose?: (build: () => ElementTarget) => void;
}) {
  const changes = useMemo(() => {
    if (!notebook || !baseline?.notebook || baseline.sha256 === snapshot?.sha256) return new Map<string, keyof typeof CHANGE_LABEL>();
    return new Map(diffNotebooks(toModel(baseline.notebook), toModel(notebook)).map((change) => [change.id, change.type]));
  }, [baseline, notebook, snapshot?.sha256]);
  const removed = useMemo(() => {
    if (!notebook || !baseline?.notebook || baseline.sha256 === snapshot?.sha256) return [];
    return diffNotebooks(toModel(baseline.notebook), toModel(notebook)).filter((change) => change.type === "removed");
  }, [baseline, notebook, snapshot?.sha256]);
  if (!notebook) return <p className="text-ui-sm text-foreground-subtle">This notebook has no cells.</p>;
  const commented = new Set(comments.flatMap((comment) => (comment.anchor.target.type === "notebookCell" ? [comment.anchor.target.cellId] : [])));
  return (
    <div className="space-y-3" data-testid="notebook-view" aria-label="Notebook">
      {removed.length > 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="notebook-removed">{`Removed since first opened: ${removed.map((change) => change.id).join(", ")}`}</p>
      ) : null}
      {notebook.cells.map((cell) => {
        const change = changes.get(cell.id);
        return (
          <section
            key={cell.id}
            aria-label={`${cell.kind} cell ${cell.id}`}
            data-testid="notebook-cell"
            data-cell-id={cell.id}
            data-change={change && change !== "unchanged" ? change : undefined}
            className={`space-y-1 rounded-lg border bg-card px-3 py-2 ${commented.has(cell.id) ? "border-input-border-focused" : "border-border"}`}
          >
            <div className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
              <span className="font-mono">{cell.kind === "code" ? `In [${cell.executionCount ?? " "}]` : cell.kind}</span>
              {change && change !== "unchanged" ? <span className="rounded bg-surface-hover px-1 text-foreground" data-testid="notebook-cell-change">{CHANGE_LABEL[change]}</span> : null}
              {snapshot && onChoose ? <Button
                type="button"
                size="sm"
                variant="outline"
                className="ml-auto"
                data-testid="notebook-comment-cell"
                aria-label={`Comment on cell ${cell.id}`}
                onClick={() => onChoose(() => buildNotebookCellTarget(snapshot, cell.id))}
              >
                Comment
              </Button> : null}
            </div>
            {cell.kind === "markdown" ? (
              <MessageResponse className="min-w-0 break-words" confineImagesToWorkspace>{cell.source}</MessageResponse>
            ) : (
              <pre className="overflow-auto whitespace-pre-wrap font-mono text-ui-sm">{cell.source}</pre>
            )}
            {cell.outputs.map((output, index) => (
              <Output key={index} output={output} />
            ))}
          </section>
        );
      })}
    </div>
  );
}

export function NotebookFilePreview({ content, source }: { content: string; source: ReactNode }) {
  const [showSource, setShowSource] = useState(false);
  const parsed = useMemo(() => {
    try { return { model: parseNotebook(content) }; }
    catch (error) { return { error: error instanceof Error ? error.message : "Invalid notebook." }; }
  }, [content]);
  return <div className="flex h-full min-h-0 flex-col">
    <div className="shrink-0 px-3 py-1">
      {parsed.model ? <Button type="button" size="sm" variant="ghost" onClick={() => setShowSource(!showSource)}>
        {showSource ? "Preview" : "Source"}
      </Button> : <p role="status" className="text-ui-sm">{parsed.error}</p>}
    </div>
    <div className="min-h-0 flex-1 overflow-auto">
      {parsed.model && !showSource ? <NotebookElements notebook={parsed.model} comments={[]} /> : source}
    </div>
  </div>;
}
