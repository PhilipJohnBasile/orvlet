/**
 * Search arXiv / Hugging Face Papers (specs/model-lab-research-library.md, search leg): renders and
 * types nothing over the network. One submit sends one search request; adding a result is a second
 * explicit action through the normal add admission.
 */
import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import type {
  PaperSearchSource,
  RemotePaperCandidate,
  ResearchLibraryRequest,
  ResearchLibraryResult,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export function ResearchPaperSearchCard({
  research,
  run,
  busy,
  onAdded,
}: {
  research: (request: ResearchLibraryRequest) => Promise<ResearchLibraryResult>;
  run: (work: () => Promise<void>) => Promise<void>;
  busy: boolean;
  onAdded: (alreadyPresent: boolean) => Promise<void>;
}) {
  const [source, setSource] = useState<PaperSearchSource>("arxiv");
  const [query, setQuery] = useState("");
  const [candidates, setCandidates] = useState<readonly RemotePaperCandidate[] | null>(null);

  const search = () =>
    run(async () => {
      const result = await research({
        op: "searchRemotePapers",
        source,
        query: query.trim(),
      });
      if (result.op === "searchRemotePapers") setCandidates(result.candidates);
    });

  const addCandidate = (candidate: RemotePaperCandidate) =>
    run(async () => {
      const added = await research({ op: "addPaperByArxiv", arxivId: candidate.arxivId });
      if (added.op === "addPaperByArxiv") {
        setCandidates((current) =>
          current?.map((item) =>
            item.arxivId === candidate.arxivId
              ? { ...item, inLibrary: true, libraryPaperId: added.paper.id }
              : item,
          ) ?? current,
        );
        await onAdded(added.alreadyPresent);
      }
    });

  return (
    <div className="space-y-2">
      <div className="text-ui-sm font-medium text-foreground">Search papers</div>
      <SettingsGroupCard>
        <div className="space-y-3 px-4 py-3">
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">
              Search in
              <Select value={source} onValueChange={(value) => setSource(value as PaperSearchSource)}>
                <SelectTrigger aria-label="Paper search source" className="w-44">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="arxiv">arXiv</SelectItem>
                  <SelectItem value="huggingface">Hugging Face Papers</SelectItem>
                </SelectContent>
              </Select>
            </label>
            <label className="flex min-w-64 flex-1 flex-col gap-1 text-ui-xs text-foreground-subtle">
              Title, author or topic
              <Input
                value={query}
                aria-label="Remote paper search"
                onChange={(event) => setQuery(event.target.value)}
              />
            </label>
            <Button
              type="button"
              size="sm"
              disabled={busy || query.trim().length < 2}
              data-testid="papers-search-remote"
              onClick={() => void search()}
            >
              Search
            </Button>
            {busy ? (
              <Loader2Icon
                className="size-4 animate-spin text-foreground-subtle"
                aria-hidden="true"
              />
            ) : null}
          </div>
          <p className="text-ui-xs text-foreground-subtle">
            Searching contacts the source you picked, once, when you press Search. Results are not
            saved; add a paper to store it in the library.
          </p>
          {candidates !== null ? (
            candidates.length === 0 ? (
              <p className="text-ui-sm text-foreground-subtle" data-testid="papers-search-empty">
                No papers matched. Nothing was saved.
              </p>
            ) : (
              <ul className="space-y-2" data-testid="papers-search-results">
                {candidates.map((candidate) => (
                  <li
                    key={candidate.arxivId}
                    className="space-y-1 rounded border border-border px-3 py-2"
                    data-testid="papers-search-result"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-ui-sm font-medium text-foreground">
                        {candidate.title ?? candidate.arxivId}
                      </span>
                      {candidate.inLibrary ? (
                        <span className="text-ui-xs text-foreground-subtle">Already in library</span>
                      ) : (
                        <Button
                          type="button"
                          size="sm"
                          variant="outline"
                          disabled={busy}
                          data-testid="papers-search-add"
                          onClick={() => void addCandidate(candidate)}
                        >
                          Add and fetch
                        </Button>
                      )}
                    </div>
                    <div className="text-ui-xs text-foreground-subtle">
                      arXiv:{candidate.arxivId}
                      {candidate.publishedAt ? ` · ${candidate.publishedAt.slice(0, 10)}` : ""}
                      {candidate.authors?.length ? ` · ${candidate.authors.join(", ")}` : ""}
                    </div>
                    {candidate.abstract ? (
                      <p className="line-clamp-3 text-ui-xs leading-4 text-foreground-subtle">
                        {candidate.abstract}
                      </p>
                    ) : null}
                  </li>
                ))}
              </ul>
            )
          ) : null}
        </div>
      </SettingsGroupCard>
    </div>
  );
}
