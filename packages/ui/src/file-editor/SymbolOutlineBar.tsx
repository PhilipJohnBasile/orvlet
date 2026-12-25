// Filterable, keyboard-navigable Go to Symbol bar (specs/file-editor.md, "Go to line / column and
// symbol outline"). Reads LSP document symbols when available, else Tree-sitter or Markdown headings.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { LoaderIcon, SearchIcon, XIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { filterOutlineSymbols, type OutlineCollectionResult } from "./codemirror/symbolOutline.js";
import type { DocumentOutlineSymbol } from "./codemirror/treeSitterSyntaxOutline.js";

export function SymbolOutlineBar({
  open,
  fileName,
  loadSymbols,
  onSelect,
  onClose,
}: {
  open: boolean;
  fileName: string;
  loadSymbols: () => Promise<OutlineCollectionResult>;
  onSelect: (symbol: DocumentOutlineSymbol) => void;
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<OutlineCollectionResult | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const generationRef = useRef(0);

  useEffect(() => {
    if (!open) return;
    const generation = ++generationRef.current;
    setQuery("");
    setActiveIndex(0);
    setError(null);
    setLoading(true);
    requestAnimationFrame(() => inputRef.current?.focus());
    void loadSymbols()
      .then((collected) => {
        if (generation !== generationRef.current) return;
        setResult(collected);
      })
      .catch((err: unknown) => {
        if (generation !== generationRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      })
      .finally(() => {
        if (generation === generationRef.current) setLoading(false);
      });
    return () => {
      generationRef.current += 1;
    };
  }, [open, fileName, loadSymbols]);

  const filtered = useMemo(
    () => (result ? filterOutlineSymbols(result.symbols, query) : []),
    [result, query],
  );

  useEffect(() => {
    setActiveIndex(0);
  }, [query, result]);

  if (!open) return null;

  const commit = (symbol: DocumentOutlineSymbol | undefined) => {
    if (!symbol) return;
    onSelect(symbol);
    onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex((idx) => (idx + 1) % filtered.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filtered.length > 0) setActiveIndex((idx) => (idx - 1 + filtered.length) % filtered.length);
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      commit(filtered[activeIndex]);
    }
  };

  return (
    <div
      className="flex shrink-0 flex-col border-b border-border bg-popover text-popover-foreground"
      role="region"
      aria-label="Go to symbol"
      data-testid="file-editor-symbol-outline"
      onKeyDown={handleKeyDown}
    >
      <div className="flex items-center gap-1.5 px-2.5 py-1.5">
        <SearchIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(event) => setQuery(event.currentTarget.value)}
          placeholder="Go to symbol…"
          aria-label="Filter symbols"
          spellCheck={false}
          data-testid="file-editor-symbol-outline-input"
          className="h-6 min-w-0 flex-1 rounded-md border border-input-border bg-input px-2 text-ui-sm text-foreground placeholder:text-foreground-subtlest focus-visible:border-input-border-focused focus-visible:bg-input-focused focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
        />
        {result && result.symbols.length > 0 ? (
          <span className="shrink-0 font-mono text-ui-xs tabular-nums text-foreground-subtlest">
            {filtered.length}/{result.symbols.length}
          </span>
        ) : null}
        <Button
          type="button"
          size="icon-xs"
          variant="ghost"
          onClick={onClose}
          title="Close (Esc)"
          aria-label="Close symbol outline"
        >
          <XIcon className="size-3.5" aria-hidden="true" />
        </Button>
      </div>
      <div className="max-h-56 overflow-y-auto border-t border-border px-1 py-1">
        {loading ? (
          <div className="flex items-center gap-1.5 px-2 py-1.5 text-ui-sm text-foreground-subtle">
            <LoaderIcon className="size-3.5 animate-spin" aria-hidden="true" />
            <span>Reading symbols…</span>
          </div>
        ) : error ? (
          <p className="px-2 py-1.5 text-ui-sm text-destructive" role="alert">
            {error}
          </p>
        ) : result?.source === "none" ? (
          <p className="px-2 py-1.5 text-ui-sm text-foreground-subtle">
            No symbol outline is available for {fileName}.
          </p>
        ) : filtered.length === 0 ? (
          <p className="px-2 py-1.5 text-ui-sm text-foreground-subtle">
            {query.trim() ? "No matching symbols." : "No symbols found in this file."}
          </p>
        ) : (
          <ul role="listbox" aria-label="Document symbols" className="space-y-0.5">
            {filtered.map((symbol, index) => {
              const selected = index === activeIndex;
              return (
                <li key={`${symbol.kind}-${symbol.name}-${symbol.line}-${symbol.column}-${index}`} role="option" aria-selected={selected}>
                  <button
                    type="button"
                    data-testid="file-editor-symbol-item"
                    className={cn(
                      "flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1 text-left text-ui-sm transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring",
                      selected ? "bg-selected text-foreground" : "text-foreground hover:bg-hover",
                    )}
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => commit(symbol)}
                  >
                    <span className="w-16 shrink-0 truncate font-mono text-ui-xs text-foreground-subtle">
                      {symbol.kind}
                    </span>
                    <span className="min-w-0 flex-1 truncate font-mono text-ui-sm text-foreground">
                      {symbol.name}
                    </span>
                    {symbol.container ? (
                      <span className="hidden max-w-36 shrink-0 truncate text-ui-xs text-foreground-subtlest sm:inline">
                        {symbol.container}
                      </span>
                    ) : null}
                    <span className="shrink-0 font-mono text-ui-xs tabular-nums text-foreground-subtlest">
                      :{symbol.line}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}
