// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Batch PR review guides panel inside ReviewGuideDialog (specs/review-guide.md, specs/agent-pr-ci-mcp-tools.md).
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  GitHubPullRequest,
  ReviewGuideBatchOutcome,
  ReviewGuideRunStartOutcome,
  ReviewGuideRunState,
} from "@orvlet/shared";
import { LoaderIcon, RefreshCw } from "lucide-react";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export function ReviewGuideBatchPanel({
  scope,
  instructions,
  active,
}: {
  scope: { workspacePath: string; workspaceIdentity?: string };
  instructions: string;
  active: boolean;
}) {
  const { gitService } = useServices();
  const [prs, setPrs] = useState<GitHubPullRequest[]>([]);
  const [selected, setSelected] = useState<number[]>([]);
  const [runs, setRuns] = useState<Record<number, ReviewGuideRunState | null>>({});
  const [batchOutcomes, setBatchOutcomes] = useState<ReviewGuideBatchOutcome[] | null>(null);
  const [runOutcomes, setRunOutcomes] = useState<ReviewGuideRunStartOutcome[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [working, setWorking] = useState<"sync" | "async" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const loadedForRef = useRef<string | null>(null);
  const generationRef = useRef(0);
  const scopeKey = `${scope.workspaceIdentity?.trim() || scope.workspacePath}`;
  const scopeKeyRef = useRef(scopeKey);
  scopeKeyRef.current = scopeKey;

  const refreshStatuses = useCallback(
    async (numbers: readonly number[], generation: number, expectedKey: string) => {
      if (typeof gitService.getReviewGuideRun !== "function" || numbers.length === 0) return;
      const entries = await Promise.all(
        numbers.slice(0, 20).map(async (number) => {
          try {
            const state = await gitService.getReviewGuideRun({ ...scope, number });
            return [number, state] as const;
          } catch {
            return [number, null] as const;
          }
        }),
      );
      if (generation !== generationRef.current || scopeKeyRef.current !== expectedKey) return;
      setRuns((current) => {
        const next = { ...current };
        for (const [number, state] of entries) next[number] = state;
        return next;
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scopeKey tracks workspacePath & workspaceIdentity stability.
    [gitService, scopeKey],
  );

  const loadPullRequests = useCallback(async () => {
    const expectedKey = scopeKeyRef.current;
    const generation = ++generationRef.current;
    setLoading(true);
    setError(null);
    if (typeof gitService.listPullRequests !== "function") {
      setLoading(false);
      setError("Pull request listing is unavailable in this host.");
      return;
    }
    try {
      const listed = await gitService.listPullRequests({ ...scope, state: "open" });
      if (generation !== generationRef.current || scopeKeyRef.current !== expectedKey) return;
      if (!listed.ok) {
        setError(listed.error.message);
        return;
      }
      setPrs(listed.value);
      setSelected((current) => {
        const openSet = new Set(listed.value.map((item) => item.number));
        const kept = current.filter((number) => openSet.has(number));
        return kept.length > 0 ? kept : listed.value.slice(0, 10).map((item) => item.number);
      });
      await refreshStatuses(listed.value.map((item) => item.number), generation, expectedKey);
    } catch (caught) {
      if (generation === generationRef.current && scopeKeyRef.current === expectedKey) {
        setError(getErrorMessage(caught));
      }
    } finally {
      if (generation === generationRef.current && scopeKeyRef.current === expectedKey) {
        setLoading(false);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- scopeKey tracks workspacePath & workspaceIdentity stability.
  }, [gitService, refreshStatuses, scopeKey]);

  useEffect(() => {
    loadedForRef.current = null;
    generationRef.current += 1;
    setPrs([]);
    setSelected([]);
    setRuns({});
    setBatchOutcomes(null);
    setRunOutcomes(null);
    setError(null);
  }, [scopeKey]);

  useEffect(() => {
    if (!active || loadedForRef.current === scopeKey) return;
    loadedForRef.current = scopeKey;
    void loadPullRequests();
  }, [active, loadPullRequests, scopeKey]);

  const toggle = (number: number, checked: boolean) => {
    setSelected((current) =>
      checked ? (current.includes(number) ? current : [...current, number]) : current.filter((item) => item !== number),
    );
  };

  const runSequential = async () => {
    if (selected.length === 0 || typeof gitService.startReviewGuides !== "function") return;
    const expectedKey = scopeKeyRef.current;
    setWorking("sync");
    setError(null);
    setBatchOutcomes(null);
    try {
      const outcomes = await gitService.startReviewGuides({
        ...scope,
        numbers: selected.slice(0, 10),
        ...(instructions.trim() ? { instructions } : {}),
      });
      if (scopeKeyRef.current !== expectedKey) return;
      setBatchOutcomes(outcomes);
      const generation = generationRef.current;
      await refreshStatuses(selected, generation, expectedKey);
    } catch (caught) {
      if (scopeKeyRef.current === expectedKey) setError(getErrorMessage(caught));
    } finally {
      if (scopeKeyRef.current === expectedKey) setWorking(null);
    }
  };

  const startAsyncRuns = async () => {
    if (selected.length === 0 || typeof gitService.startReviewGuideRuns !== "function") return;
    const expectedKey = scopeKeyRef.current;
    setWorking("async");
    setError(null);
    setRunOutcomes(null);
    try {
      const outcomes = await gitService.startReviewGuideRuns({
        ...scope,
        numbers: selected.slice(0, 20),
        ...(instructions.trim() ? { instructions } : {}),
      });
      if (scopeKeyRef.current !== expectedKey) return;
      setRunOutcomes(outcomes);
      const generation = generationRef.current;
      await refreshStatuses(selected, generation, expectedKey);
    } catch (caught) {
      if (scopeKeyRef.current === expectedKey) setError(getErrorMessage(caught));
    } finally {
      if (scopeKeyRef.current === expectedKey) setWorking(null);
    }
  };

  return (
    <div className="space-y-3 pt-2" data-testid="review-guide-batch-panel">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={loading || working !== null} onClick={() => void loadPullRequests()} data-testid="review-guide-batch-reload">
          <RefreshCw className={loading ? "size-3.5 animate-spin" : "size-3.5"} />
          Reload open PRs
        </Button>
        {prs.length > 0 ? (
          <>
            <Button type="button" size="sm" variant="ghost" disabled={working !== null} onClick={() => setSelected(prs.slice(0, 20).map((item) => item.number))}>
              Select up to 20
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={working !== null || selected.length === 0} onClick={() => setSelected([])}>
              Clear
            </Button>
          </>
        ) : null}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={loading || working !== null || prs.length === 0}
          onClick={() => void refreshStatuses(prs.map((item) => item.number), generationRef.current, scopeKey)}
          data-testid="review-guide-batch-refresh-status"
        >
          Refresh run status
        </Button>
      </div>
      {error ? (
        <p role="alert" className="break-words text-ui-sm text-destructive" data-testid="review-guide-batch-error">
          {error}
        </p>
      ) : null}
      {loading && prs.length === 0 ? (
        <p role="status" className="text-ui-sm text-foreground-subtle">Loading open pull requests…</p>
      ) : prs.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="review-guide-batch-empty">No open pull requests found.</p>
      ) : (
        <ul className="max-h-56 space-y-1 overflow-auto rounded-md border border-border p-2" data-testid="review-guide-batch-list">
          {prs.map((pr) => {
            const run = runs[pr.number] ?? null;
            return (
              <li key={pr.number} className="flex items-center gap-2 text-ui-sm">
                <Checkbox
                  aria-label={`Select pull request #${pr.number}`}
                  data-testid={`review-guide-batch-select-${pr.number}`}
                  checked={selected.includes(pr.number)}
                  disabled={working !== null}
                  onCheckedChange={(checked) => toggle(pr.number, checked === true)}
                />
                <span className="font-mono text-foreground-subtle">#{pr.number}</span>
                <span className="min-w-0 flex-1 truncate">{pr.title}</span>
                {run?.status === "running" ? (
                  <Badge variant="outline" data-testid={`review-guide-run-badge-${pr.number}`}>
                    Running ({run.headSha.slice(0, 7)})
                  </Badge>
                ) : run?.status === "failed" ? (
                  <Badge variant="outline" className="text-destructive" title={run.error} data-testid={`review-guide-run-badge-${pr.number}`}>
                    Failed
                  </Badge>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={selected.length === 0 || working !== null}
          onClick={() => void runSequential()}
          data-testid="review-guide-batch-sync"
        >
          {working === "sync" ? <LoaderIcon className="size-3.5 animate-spin" /> : null}
          Write selected ({Math.min(selected.length, 10)} max 10)
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={selected.length === 0 || working !== null}
          onClick={() => void startAsyncRuns()}
          data-testid="review-guide-batch-async"
        >
          {working === "async" ? <LoaderIcon className="size-3.5 animate-spin" /> : null}
          Start background runs ({Math.min(selected.length, 20)} max 20)
        </Button>
      </div>
      {batchOutcomes ? (
        <ul className="space-y-1 rounded-md border border-border p-2 text-ui-sm" data-testid="review-guide-batch-outcomes">
          {batchOutcomes.map((item) => (
            <li key={item.number}>
              <span className="font-mono">#{item.number}</span> · {item.status} — {item.message}
            </li>
          ))}
        </ul>
      ) : null}
      {runOutcomes ? (
        <ul className="space-y-1 rounded-md border border-border p-2 text-ui-sm" data-testid="review-guide-run-outcomes">
          {runOutcomes.map((item) => (
            <li key={item.number}>
              <span className="font-mono">#{item.number}</span> · {item.outcome} — {item.detail}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
