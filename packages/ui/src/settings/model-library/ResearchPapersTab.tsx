/**
 * Model library → Papers (specs/model-lab-research-library.md, ledger row 1613): the local research
 * library. Mounting reads only Main's local index; a paper is fetched only when the user submits
 * Add and fetch. Paper text is never used as training data automatically.
 */
import { useCallback, useEffect, useState } from "react";
import type {
  OrvletEngineModel,
  ResearchLibraryRequest,
  ResearchLibraryResult,
  ResearchPaperSummary,
  TrainingRequest,
  TrainingResult,
} from "@orvlet/shared";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { ResearchPaperAddCard } from "./ResearchPaperAddCard.js";
import { ResearchPaperSearchCard } from "./ResearchPaperSearchCard.js";
import { ResearchPaperRow } from "./ResearchPaperRow.js";

export function ResearchPapersTab({
  models,
  onReveal,
}: {
  models: readonly OrvletEngineModel[];
  onReveal: (path: string) => void;
}) {
  const platform = usePlatform();
  const [papers, setPapers] = useState<readonly ResearchPaperSummary[]>([]);
  const [query, setQuery] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const call = useCallback(
    async (request: TrainingRequest): Promise<TrainingResult> => {
      if (!platform.trainAndExport)
        throw new Error("The research library runs only in the Orvlet desktop app.");
      const result = await platform.trainAndExport(request);
      if (!result.ok) throw new Error(result.error ?? "The request failed.");
      return result;
    },
    [platform],
  );

  const research = useCallback(
    async (request: ResearchLibraryRequest): Promise<ResearchLibraryResult> => {
      const result = await call(request);
      const researchResult = result.researchLibraryResult;
      if (!researchResult || researchResult.op !== request.op)
        throw new Error("Main returned no matching research library result.");
      return researchResult;
    },
    [call],
  );

  const refresh = useCallback(
    async (search: string) => {
      const result = await research({
        op: "listPapers",
        ...(search.trim() ? { query: search.trim() } : {}),
      });
      if (result.op === "listPapers") setPapers(result.papers);
    },
    [research],
  );

  // The only mount-time read is Main's local index; nothing is fetched.
  useEffect(() => {
    void refresh("").catch((listError: unknown) => {
      logger.warn("[Papers] Reading the research library failed", listError);
      setError(listError instanceof Error ? listError.message : String(listError));
    });
  }, [refresh]);

  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await work();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      setBusy(false);
    }
  };

  if (!platform.trainAndExport) {
    return (
      <p className="text-ui-sm text-foreground-subtle" data-testid="papers-unavailable">
        The research library runs only in the Orvlet desktop app.
      </p>
    );
  }

  return (
    <div className="space-y-5" data-testid="research-papers-tab">
      <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
        Papers for Model Lab, stored on this Mac with the metadata exactly as fetched or entered.
        Fetching happens only when you submit an add below; opening this tab reads the local library
        only. Paper text is never used as training data automatically — linking a paper to a
        dataset, model or job records the connection and nothing more.
      </p>
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="papers-error">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="papers-notice">
          {notice}
        </p>
      ) : null}

      <ResearchPaperSearchCard
        research={research}
        run={run}
        busy={busy}
        onAdded={async (alreadyPresent) => {
          setNotice(
            alreadyPresent
              ? "This paper is already in the library; nothing was fetched again."
              : "Paper added to the library.",
          );
          await refresh(query);
        }}
      />

      <ResearchPaperAddCard
        research={research}
        run={run}
        busy={busy}
        selectFile={() => platform.selectFile()}
        onAdded={async (alreadyPresent) => {
          setNotice(
            alreadyPresent
              ? "This paper is already in the library; nothing was fetched again."
              : "Paper added to the library.",
          );
          await refresh(query);
        }}
      />

      <div className="space-y-2">
        <div className="flex flex-wrap items-end justify-between gap-2">
          <div className="text-ui-sm font-medium text-foreground">Library ({papers.length})</div>
          <label className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
            Search title, authors, text and notes
            <Input
              value={query}
              aria-label="Search papers"
              className="w-64"
              onChange={(event) => {
                setQuery(event.target.value);
                void refresh(event.target.value).catch((searchError: unknown) =>
                  setError(
                    searchError instanceof Error ? searchError.message : String(searchError),
                  ),
                );
              }}
            />
          </label>
        </div>
        {papers.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="papers-empty">
            No papers yet. Add one above; its metadata is stored exactly as fetched or entered.
          </p>
        ) : (
          <SettingsGroupCard>
            {papers.map(({ paper, excerpt }) => (
              <ResearchPaperRow
                key={paper.id}
                paper={paper}
                excerpt={excerpt}
                models={models}
                research={research}
                call={call}
                run={run}
                busy={busy}
                openExternal={(url) => platform.openExternal(url)}
                onReveal={onReveal}
                onChanged={() => refresh(query)}
                onNotice={setNotice}
              />
            ))}
          </SettingsGroupCard>
        )}
      </div>
    </div>
  );
}
