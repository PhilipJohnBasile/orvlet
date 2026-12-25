// Quick open file finder (specs/quick-open-file-finder.md): a dialog with a query box and the workspace's matching files;
// Enter opens the highlighted file in the editor like a click in the file tree.
import { useEffect, useRef, useState } from "react";
import type { WorkspaceFileEntry } from "@orvlet/shared";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { addQuickOpenListener, moveQuickOpenSelection } from "@/quick-open/quickOpenModel.js";
import { createCodeViewerSourceForWorkspaceFile } from "@/workspace-file-tree/model.js";
import type { CodeViewerSource } from "@/lib/codeViewer.js";

const RESULT_LIMIT = 30;

interface QuickOpenHostProps {
  workspacePath: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string | null;
  onOpenCodeViewer: (source: CodeViewerSource, options?: { preview?: boolean }) => void;
}

/** Mounted once per window; opens on `requestQuickOpen`. */
export function QuickOpenHost(props: QuickOpenHostProps) {
  const [request, setRequest] = useState<{ query: string; key: number } | null>(null);
  useEffect(() => addQuickOpenListener((next) => setRequest({ query: next.query, key: Date.now() })), []);
  return request ? <QuickOpenDialog key={request.key} {...props} initialQuery={request.query} onClose={() => setRequest(null)} /> : null;
}

function QuickOpenDialog({
  workspacePath,
  workspaceIdentity,
  workspaceRemoteSessionId,
  onOpenCodeViewer,
  initialQuery,
  onClose,
}: QuickOpenHostProps & { initialQuery: string; onClose: () => void }) {
  const { fileService } = useServices();
  const [query, setQuery] = useState(initialQuery);
  const [entries, setEntries] = useState<WorkspaceFileEntry[]>([]);
  const [selected, setSelected] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    void fileService
      .searchWorkspaceFiles({ rootPath: workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), query, limit: RESULT_LIMIT })
      .then((found) => {
        if (!active) return;
        setEntries(found.filter((entry) => entry.type === "file"));
        setSelected(0);
        setError(null);
        setLoading(false);
      })
      .catch((cause: unknown) => {
        if (!active) return;
        logger.warn("[quick-open] search failed", { message: cause instanceof Error ? cause.message : String(cause) });
        setEntries([]);
        setError("Could not search this workspace's files.");
        setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [fileService, workspacePath, workspaceIdentity, query]);

  const open = (entry: WorkspaceFileEntry | undefined) => {
    if (!entry) return;
    const source = createCodeViewerSourceForWorkspaceFile(entry.path);
    onOpenCodeViewer(
      {
        ...(source.type === "file" ? { ...source, openMode: "edit" as const } : source),
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...(workspaceRemoteSessionId ? { workspaceRemoteSessionId } : {}),
      } as CodeViewerSource,
      { preview: true },
    );
    onClose();
  };

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="max-w-xl gap-3" data-testid="quick-open-dialog">
        <DialogHeader>
          <DialogTitle>Open file</DialogTitle>
          <DialogDescription>Type part of a file name or path. Enter opens the highlighted file.</DialogDescription>
        </DialogHeader>
        <Input
          ref={inputRef}
          autoFocus
          value={query}
          placeholder="File name or path"
          aria-label="File name or path"
          data-testid="quick-open-query"
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setSelected((index) => moveQuickOpenSelection(index, entries.length, event.key));
            } else if (event.key === "Enter") {
              event.preventDefault();
              open(entries[selected]);
            }
          }}
        />
        {error ? (
          <p className="text-ui-base text-destructive" role="alert">
            {error}
          </p>
        ) : (
          <ul className="flex max-h-72 flex-col overflow-auto" role="listbox" aria-label="Matching files" data-testid="quick-open-results">
            {entries.map((entry, index) => (
              <li
                key={entry.path}
                role="option"
                aria-selected={index === selected}
                data-testid="quick-open-result"
                data-relative-path={entry.relativePath}
                className={index === selected ? "cursor-default rounded-md bg-selected px-2 py-1 text-ui-base" : "cursor-default rounded-md px-2 py-1 text-ui-base hover:bg-hover"}
                onMouseEnter={() => setSelected(index)}
                onClick={() => open(entry)}
              >
                <span className="font-medium text-foreground">{entry.name}</span>
                <span className="ml-2 text-ui-sm text-foreground-subtle">{entry.relativePath}</span>
              </li>
            ))}
            {!loading && entries.length === 0 ? <li className="px-2 py-1 text-ui-sm text-foreground-subtle">No matching files.</li> : null}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
