// Preview in Settings → Code map (specs/code-map.md, "Interface"): runs the same Host answers the
// CodeMap tool gets, from the built index, and shows the text literally (the architecture diagram is
// rendered with the transcript's Mermaid renderer).
import { useEffect, useRef, useState } from "react";
import type { CodeMapQuery, CodeMapQueryResult, CodeMapWorkspaceRef } from "@orvlet/shared";
import type { ICodeMapService } from "@orvlet/services";
import { MermaidBlock } from "@/components/ai-elements/mermaid-block.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { codeMapErrorText } from "@/settings/code-map/useCodeMapStatus.js";
import { useOrvletStoreWithDefault } from "@/store/StoreProvider.js";

type PreviewTab = "map" | "symbols" | "architecture" | "search" | "topics";

const TABS: { id: PreviewTab; label: string }[] = [
  { id: "map", label: "Map" },
  { id: "symbols", label: "Symbols" },
  { id: "architecture", label: "Architecture" },
  { id: "search", label: "Search" },
  { id: "topics", label: "Topics" },
];

const BUDGETS = [512, 1024, 2048, 4096];

function splitList(text: string): string[] {
  return text
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, 50);
}

function mermaidSource(text: string): string | null {
  const match = /```mermaid\n([\s\S]*?)\n```/u.exec(text);
  return match ? match[1]! : null;
}

export function CodeMapPreview({
  service,
  workspace,
  revision,
}: {
  service: ICodeMapService;
  workspace: CodeMapWorkspaceRef;
  /** Changes when the index was rebuilt, so a shown answer is marked as older. */
  revision: number | undefined;
}) {
  const theme = useOrvletStoreWithDefault((state) => state.theme, "system");
  const [tab, setTab] = useState<PreviewTab>("map");
  const [budget, setBudget] = useState(1024);
  const [focus, setFocus] = useState("");
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<{ tab: PreviewTab; revision: number | undefined; value: CodeMapQueryResult } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const epoch = useRef(0);

  useEffect(() => {
    epoch.current += 1;
    setResult(null);
    setError(null);
  }, [workspace.workspacePath, workspace.workspaceIdentity]);

  const run = async () => {
    let request: CodeMapQuery;
    if (tab === "map") {
      const names = splitList(focus);
      const focusFiles = names.filter((name) => name.includes("/") || /\.(?:[cm]?[jt]sx?|pyi?)$/u.test(name));
      const focusSymbols = names.filter((name) => !focusFiles.includes(name));
      request = {
        action: "map",
        budgetTokens: budget,
        ...(focusFiles.length > 0 ? { focusFiles } : {}),
        ...(focusSymbols.length > 0 ? { focusSymbols } : {}),
      };
    } else if (tab === "architecture" || tab === "topics") {
      request = { action: tab };
    } else {
      if (!query.trim()) return;
      request = { action: tab, query: query.trim(), limit: tab === "search" ? 8 : 20 };
    }
    const current = ++epoch.current;
    setBusy(true);
    try {
      const value = await service.query({ workspace, query: request });
      if (current !== epoch.current) return;
      setResult({ tab, revision, value });
      setError(null);
    } catch (queryError) {
      if (current !== epoch.current) return;
      setResult(null);
      setError(codeMapErrorText(queryError));
    } finally {
      if (current === epoch.current) setBusy(false);
    }
  };

  const shown = result?.tab === tab ? result : null;
  const diagram = shown?.value.action === "architecture" ? mermaidSource(shown.value.text) : null;

  return (
    <div className="space-y-3 px-4 py-3" data-testid="code-map-preview">
      <div className="flex flex-wrap gap-1" role="tablist" aria-label="Code map preview">
        {TABS.map((entry) => (
          <Button
            key={entry.id}
            type="button"
            role="tab"
            size="sm"
            aria-selected={tab === entry.id}
            variant={tab === entry.id ? "secondary" : "ghost"}
            onClick={() => {
              epoch.current += 1;
              setBusy(false);
              setTab(entry.id);
              setError(null);
            }}
          >
            {entry.label}
          </Button>
        ))}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {tab === "map" ? (
          <>
            <Select value={String(budget)} onValueChange={(value) => setBudget(Number(value))}>
              <SelectTrigger aria-label="Token budget" className="w-36 min-w-0 justify-between">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {BUDGETS.map((value) => (
                  <SelectItem key={value} value={String(value)}>
                    {value.toLocaleString("en-US")} tokens
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              value={focus}
              placeholder="Focus files or symbols, separated by commas (optional)"
              aria-label="Focus files or symbols"
              className="min-w-48 flex-1"
              onChange={(event) => setFocus(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") void run();
              }}
            />
          </>
        ) : tab === "architecture" || tab === "topics" ? null : (
          <Input
            value={query}
            placeholder={tab === "symbols" ? "Symbol name, Class.method or an abbreviation" : "Words or code to find"}
            aria-label={tab === "symbols" ? "Symbol to look up" : "Code search query"}
            className="min-w-48 flex-1"
            onChange={(event) => setQuery(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") void run();
            }}
          />
        )}
        <Button type="button" disabled={busy || ((tab === "symbols" || tab === "search") && !query.trim())} onClick={() => void run()}>
          {tab === "architecture" ? "Draw diagram" : tab === "topics" ? "Find topics" : tab === "map" ? "Show map" : tab === "symbols" ? "Look up" : "Search"}
        </Button>
      </div>
      {error ? <div className="text-ui-base text-destructive">{error}</div> : null}
      {shown ? (
        <div className="space-y-2">
          {shown.revision !== revision ? (
            <p className="text-ui-sm text-foreground-subtle">The code map changed since this answer. Run it again to update it.</p>
          ) : null}
          {shown.value.note ? <p className="text-ui-sm text-foreground-subtle">{shown.value.note}</p> : null}
          {diagram ? <MermaidBlock code={diagram} theme={theme} className="rounded-lg border border-border" /> : null}
          <pre
            className="max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-lg border border-border bg-muted/40 p-3 font-mono text-ui-sm text-foreground"
            data-testid="code-map-preview-text"
          >
            {shown.value.text}
          </pre>
        </div>
      ) : null}
    </div>
  );
}
