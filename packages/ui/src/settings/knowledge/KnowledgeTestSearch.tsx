// Test search in Settings → Knowledge (specs/knowledge-collections.md): runs the same Host search
// the KnowledgeSearch tool uses and shows the ranked passages with their citations.
import { useState } from "react";
import { Search } from "lucide-react";
import {
  formatKnowledgeLocation,
  type KnowledgeCollectionView,
  type KnowledgeMacSourceView,
  type KnowledgeSearchResult,
  type KnowledgeSearchResponse,
  type KnowledgeWorkspaceRef,
} from "@orvlet/shared";
import type { IKnowledgeService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { errorText } from "@/settings/knowledge/useKnowledgeCollections.js";

const ALL = "__all__";

const SOURCE_LABEL = { file: "File", notes: "Notes", mail: "Mail", calendar: "Calendar" } as const;
const MAC_COLLECTION_NAMES = { notes: "Notes on this Mac", mail: "Mail on this Mac", calendar: "Calendar on this Mac" } as const;

function sourceText(result: KnowledgeSearchResult): string | null {
  const source = result.source;
  if (!source) return null;
  const when = source.date ? `${source.dateKind ?? "dated"} ${new Date(source.date).toLocaleString()}` : "no date";
  return [SOURCE_LABEL[source.kind], source.title ? `“${source.title}”` : null, when, source.detail ?? null].filter(Boolean).join(" · ");
}

export function KnowledgeTestSearch({
  service,
  workspace,
  collections,
  macSources = [],
}: {
  service: IKnowledgeService;
  workspace: KnowledgeWorkspaceRef | null;
  collections: readonly KnowledgeCollectionView[];
  /** Enrolled, indexed Mac sources (specs/knowledge-mac-sources.md), searched with the collections. */
  macSources?: readonly KnowledgeMacSourceView[];
}) {
  const [query, setQuery] = useState("");
  const [collection, setCollection] = useState(ALL);
  const [busy, setBusy] = useState(false);
  const [response, setResponse] = useState<KnowledgeSearchResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    if (!query.trim()) return;
    setBusy(true);
    try {
      setResponse(
        await service.search({
          workspace,
          query: query.trim(),
          ...(collection !== ALL ? { collection } : {}),
          limit: 8,
        }),
      );
      setError(null);
    } catch (searchError) {
      setResponse(null);
      setError(errorText(searchError));
    } finally {
      setBusy(false);
    }
  };

  const choices = [
    ...collections.map((candidate) => ({ id: candidate.id, name: candidate.name })),
    ...macSources.map((source) => ({ id: `kc_mac-${source.kind}`, name: MAC_COLLECTION_NAMES[source.kind] })),
  ];
  const selectedExists = collection === ALL || choices.some((candidate) => candidate.id === collection);

  return (
    <div className="space-y-3 px-4 py-3" data-testid="knowledge-test-search">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          value={query}
          placeholder="Ask something your files answer"
          aria-label="Test search query"
          className="min-w-48 flex-1"
          onChange={(event) => setQuery(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") void run();
          }}
        />
        <Select value={selectedExists ? collection : ALL} onValueChange={setCollection}>
          <SelectTrigger aria-label="Collection to search" className="w-48 min-w-0 justify-between">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ALL}>{macSources.length > 0 ? "All collections and Mac sources" : "All collections"}</SelectItem>
            {choices.map((candidate) => (
              <SelectItem key={candidate.id} value={candidate.id}>
                {candidate.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Button type="button" disabled={busy || !query.trim()} onClick={() => void run()}>
          <Search className="size-3.5" />
          Search
        </Button>
      </div>
      {error ? <div className="text-ui-sm text-destructive" role="alert">{error}</div> : null}
      {response ? (
        <div className="space-y-2">
          <div className="text-ui-sm text-foreground-subtle" role="status">
            {response.results.length === 0
              ? "No passages match."
              : `${response.results.length} ${response.results.length === 1 ? "passage" : "passages"} · ${response.method === "hybrid" ? "keyword and semantic ranking" : "keyword ranking"}`}
            {response.embeddingNote ? ` · ${response.embeddingNote}` : ""}
          </div>
          {(response.conflicts ?? []).map((conflict) => (
            <div key={conflict.results.join(",")} role="note" data-testid="knowledge-test-search-conflict" className="rounded-lg border border-border bg-card px-3 py-2 text-ui-sm text-foreground">
              Possibly conflicting evidence about “{conflict.subject}”: {conflict.results.map((position) => `[${position}]`).join(", ")} state different facts
              {conflict.differences.length > 0 ? ` (${conflict.differences.join("; ")})` : ""}. The newest source is [{conflict.newest}].
            </div>
          ))}
          <ol className="space-y-2" aria-label="Test search results">
            {response.results.map((result, index) => (
              <li key={`${result.collectionId}:${result.path}:${result.page ?? 0}:${result.startLine}`} className="rounded-lg border border-border bg-card px-3 py-2">
                <div className="flex min-w-0 items-baseline gap-2 text-ui-sm">
                  <span className="shrink-0 font-medium text-foreground">[{index + 1}]</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-foreground-subtle" title={result.path}>
                    {result.path}
                  </span>
                  <span className="shrink-0 text-foreground-subtle">{formatKnowledgeLocation(result)}</span>
                  <span className="shrink-0 text-ui-xs text-foreground-subtlest">
                    {result.collectionName} · {result.score}
                  </span>
                </div>
                {sourceText(result) ? (
                  <div className="mt-1 text-ui-xs text-foreground-subtle" data-testid="knowledge-test-search-source" data-source-kind={result.source?.kind}>
                    {sourceText(result)}
                  </div>
                ) : null}
                {result.heading ? <div className="mt-1 text-ui-sm font-medium text-foreground">{result.heading}</div> : null}
                <pre
                  className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap rounded-sm font-mono text-ui-sm text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
                  tabIndex={0}
                  role="region"
                  aria-label={`Passage ${index + 1} text`}
                >
                  {result.text}
                </pre>
              </li>
            ))}
          </ol>
        </div>
      ) : null}
    </div>
  );
}
