// The checked result tree and its open-in-editor action (specs/find-in-files.md).
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import type { WorkspaceFindFile } from "@orvlet/shared";
import { previewWorkspaceReplacement } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";

type Format = (id: string, values?: Record<string, string | number>) => string;

export function FindInFilesResultList({
  files,
  excluded,
  collapsed,
  replacement,
  format,
  disabled,
  onToggleFile,
  onToggleCollapse,
  onOpenFile,
  onOpenEditor,
}: {
  files: readonly WorkspaceFindFile[];
  excluded: ReadonlySet<string>;
  collapsed: ReadonlySet<string>;
  replacement: string;
  format: Format;
  disabled: boolean;
  onToggleFile(path: string): void;
  onToggleCollapse(path: string): void;
  onOpenFile(path: string, line: number): void;
  onOpenEditor(): void;
}) {
  return (
    <>
      <div className="shrink-0 px-2 pb-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={files.length === 0 || disabled}
          data-testid="find-in-files-open-editor"
          onClick={onOpenEditor}
        >
          {format("findInFiles.multibuffer.open")}
        </Button>
      </div>
      <ul className="min-h-0 flex-1 overflow-auto">
        {files.map((file) => {
          const open = !collapsed.has(file.path);
          const previewing = replacement !== "" && !excluded.has(file.path);
          return (
            <li key={file.path} data-find-file={file.relativePath}>
              <div className="flex items-center gap-1 px-2 py-0.5 hover:bg-surface-hover">
                <button
                  type="button"
                  aria-label={format(open ? "findInFiles.collapse" : "findInFiles.expand")}
                  className="text-foreground-subtle"
                  onClick={() => onToggleCollapse(file.path)}
                >
                  {open ? <ChevronDownIcon className="size-3.5" /> : <ChevronRightIcon className="size-3.5" />}
                </button>
                <input
                  type="checkbox"
                  aria-label={format("findInFiles.includeFile", { path: file.relativePath })}
                  data-find-include={file.relativePath}
                  checked={!excluded.has(file.path)}
                  onChange={() => onToggleFile(file.path)}
                />
                <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground" title={file.relativePath}>
                  {file.relativePath}
                </span>
                <span className="text-ui-xs text-foreground-subtle" title={file.truncated ? format("findInFiles.fileTruncated") : undefined} data-find-count={file.relativePath}>
                  {file.total}
                </span>
              </div>
              {open ? (
                <ul>
                  {file.matches.map((match) => {
                    const after = previewing ? previewWorkspaceReplacement(match, replacement) : null;
                    const before = match.lineText.slice(0, match.previewColumn);
                    const hit = match.lineText.slice(match.previewColumn, match.previewColumn + match.length);
                    const rest = match.lineText.slice(match.previewColumn + match.length);
                    return (
                      <li key={`${match.line}:${match.column}`}>
                        <button
                          type="button"
                          data-find-match={`${file.relativePath}:${match.line}`}
                          className="flex w-full gap-2 py-0.5 pl-9 pr-2 text-left font-mono text-ui-sm hover:bg-surface-hover"
                          onClick={() => onOpenFile(file.path, match.line)}
                        >
                          <span className="w-8 shrink-0 text-right text-foreground-subtlest">{match.line}</span>
                          <span className="min-w-0 truncate text-foreground-subtle">
                            {before}
                            <mark className={cn("rounded-sm bg-accent text-foreground", after !== null && "line-through")}>{hit}</mark>
                            {after !== null ? <span className="rounded-sm bg-diff-added text-diff-added-foreground" data-find-preview="">{after}</span> : null}
                            {rest}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              ) : null}
            </li>
          );
        })}
      </ul>
    </>
  );
}
