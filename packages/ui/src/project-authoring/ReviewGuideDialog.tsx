/**
 * Review guide (row 3047, specs/review-guide.md): the persisted guide of a pull request. Stops in reading order,
 * the calls only a maintainer can make, mechanical changes last. The guide is written in a temporary checkout on
 * the Host; this shows it, marks stops whose lines changed since, and writes or rewrites it on request.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { ReviewGuideRunState, ReviewGuideView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import type { ProjectAuthoringTarget } from "@/project-authoring/projectAuthoringRequests.js";
import { ReviewGuideBatchPanel } from "@/project-authoring/ReviewGuideBatchPanel.js";
import { ReviewFilesPanel, type ReviewFileState } from "@/git-graph/GitPullRequestReviewFilesPanel.js";

function Excerpt({ lines }: { lines: string[] }) {
  return lines.length === 0 ? null : (
    <pre className="mt-1 max-h-40 overflow-auto rounded-md bg-muted p-2 text-ui-xs">
      <code>{lines.join("\n")}</code>
    </pre>
  );
}

export function ReviewGuideDialog({
  target,
  number,
  initialTab = "guide",
  onClose,
}: {
  target: ProjectAuthoringTarget;
  number: number;
  initialTab?: "guide" | "batch";
  onClose: () => void;
}) {
  const { gitService } = useServices();
  const hasPullRequestNumber = number > 0;
  const resolvedInitialTab = !hasPullRequestNumber ? "batch" : initialTab;
  const [view, setView] = useState<ReviewGuideView | null>(null);
  const [runState, setRunState] = useState<ReviewGuideRunState | null>(null);
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [tab, setTab] = useState<string>(resolvedInitialTab);
  const [files, setFiles] = useState<ReviewFileState>({ loading: false, files: null, error: "" });
  const generation = useRef(0);
  const fileRequest = useRef<{ generation: number } | null>(null);
  const scope = { workspacePath: target.workspacePath, ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}) };

  const refreshRunState = useCallback(async () => {
    if (!hasPullRequestNumber || typeof gitService.getReviewGuideRun !== "function") return;
    const ticket = generation.current;
    try {
      const nextRun = await gitService.getReviewGuideRun({ ...scope, number });
      if (ticket === generation.current) setRunState(nextRun);
    } catch {
      // Optional run-status check should not overwrite guide errors.
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the scope is derived from the target's two stable strings
  }, [gitService, hasPullRequestNumber, number, target.workspaceIdentity, target.workspacePath]);

  const load = useCallback(async () => {
    const ticket = ++generation.current;
    fileRequest.current = null;
    setView(null);
    setRunState(null);
    setError("");
    setInstructions("");
    setBusy(false);
    setLoading(true);
    setTab(resolvedInitialTab);
    setFiles({ loading: false, files: null, error: "" });
    try {
      if (hasPullRequestNumber) {
        const next = await gitService.getReviewGuide({ ...scope, number });
        if (ticket !== generation.current) return;
        setView(next);
        if (typeof gitService.getReviewGuideRun === "function") {
          const nextRun = await gitService.getReviewGuideRun({ ...scope, number }).catch(() => null);
          if (ticket === generation.current) setRunState(nextRun);
        }
      }
      const savedInstructions = await gitService.getReviewGuideInstructions(scope);
      if (ticket === generation.current) setInstructions(savedInstructions);
    } catch (caught) {
      if (ticket === generation.current) setError(getErrorMessage(caught));
    } finally {
      if (ticket === generation.current) setLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the scope is derived from the target's two stable strings
  }, [gitService, hasPullRequestNumber, number, resolvedInitialTab, target.workspaceIdentity, target.workspacePath]);
  useEffect(() => {
    void load();
    return () => { generation.current += 1; };
  }, [load]);

  const queueSingleRun = async () => {
    if (!hasPullRequestNumber || typeof gitService.startReviewGuideRuns !== "function") return;
    const ticket = generation.current;
    setBusy(true);
    setError("");
    try {
      const outcomes = await gitService.startReviewGuideRuns({
        ...scope,
        numbers: [number],
        ...(instructions.trim() ? { instructions } : {}),
      });
      if (ticket !== generation.current) return;
      const outcome = outcomes[0];
      if (outcome?.outcome === "failed") setError(outcome.detail || "Could not queue review guide run.");
      await refreshRunState();
    } catch (caught) {
      if (ticket === generation.current) setError(getErrorMessage(caught));
    } finally {
      if (ticket === generation.current) setBusy(false);
    }
  };

  const loadFiles = async (reload = false) => {
    const ticket = generation.current;
    if (fileRequest.current?.generation === ticket || (!reload && files.files)) return;
    const request = { generation: ticket };
    fileRequest.current = request;
    setFiles({ loading: true, files: null, error: "" });
    try {
      const result = await gitService.getPullRequestReviewFiles({ ...scope, number });
      if (ticket !== generation.current || fileRequest.current !== request) return;
      setFiles(result.ok ? { loading: false, files: result.value, error: "" } : { loading: false, files: null, error: result.error.message });
    } catch (caught) {
      if (ticket === generation.current && fileRequest.current === request) setFiles({ loading: false, files: null, error: getErrorMessage(caught) });
    } finally {
      if (fileRequest.current === request) fileRequest.current = null;
    }
  };

  const write = async (rewrite: boolean) => {
    const ticket = generation.current;
    setBusy(true);
    setError("");
    try {
      const next = await gitService.generateReviewGuide({ ...scope, number, rewrite, instructions });
      if (ticket !== generation.current) return;
      setView(next);
    } catch (caught) {
      if (ticket === generation.current) setError(getErrorMessage(caught));
    } finally {
      if (ticket === generation.current) setBusy(false);
    }
  };
  const guide = view?.guide ?? null;
  const stale = new Set(view?.staleIds ?? []);
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent data-testid="review-guide-dialog" className="max-h-[88vh] gap-3 overflow-y-auto sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle>
            {hasPullRequestNumber ? `Review guide · pull request #${number}` : "Batch review guides"}
          </DialogTitle>
          <DialogDescription>
            A tour of the change in reading order. It is written in a temporary checkout that is removed afterwards; your checkout is not touched and nothing is posted to GitHub.
          </DialogDescription>
        </DialogHeader>
        <Tabs value={tab} onValueChange={(value) => { setTab(value); if (value === "files" && hasPullRequestNumber) void loadFiles(); }}>
          <TabsList aria-label={hasPullRequestNumber ? `Pull request #${number} review` : "Review guides"}>
            {hasPullRequestNumber ? <TabsTrigger value="guide" data-testid="review-guide-tab">Guide</TabsTrigger> : null}
            {hasPullRequestNumber ? <TabsTrigger value="files" data-testid="review-guide-files-tab">Files</TabsTrigger> : null}
            <TabsTrigger value="batch" data-testid="review-guide-batch-tab">Batch</TabsTrigger>
          </TabsList>
          {hasPullRequestNumber ? (
            <TabsContent value="files" forceMount hidden={tab !== "files"}>
              <Button type="button" size="sm" variant="outline" disabled={files.loading} onClick={() => void loadFiles(true)}>
                Reload changed files
              </Button>
              <ReviewFilesPanel pr={{ number }} fileState={files} related={[]} viewedError="" pendingViewed={{}} />
            </TabsContent>
          ) : null}
          <TabsContent value="batch" forceMount hidden={tab !== "batch"}>
            <ReviewGuideBatchPanel scope={scope} instructions={instructions} active={tab === "batch"} />
          </TabsContent>
          {hasPullRequestNumber ? (
            <TabsContent value="guide" forceMount hidden={tab !== "guide"}>
        <label className="block space-y-1">
          <span className="text-ui-sm font-medium">Review-guide instructions (optional)</span>
          <textarea
            aria-label="Review-guide instructions"
            data-testid="review-guide-instructions"
            className="min-h-16 w-full resize-y rounded-md border border-border bg-background p-2 text-ui-sm"
            placeholder="For example: Focus on API compatibility. Keep stops under ten."
            value={instructions}
            disabled={busy || loading}
            onChange={(event) => setInstructions(event.target.value)}
          />
        </label>
        {runState?.status === "running" ? (
          <div role="status" data-testid="review-guide-run-status" className="flex items-center justify-between gap-2 rounded-md border border-border p-2 text-ui-sm text-foreground">
            <span>Background review-guide run in progress ({runState.headSha.slice(0, 7)})…</span>
            <Button type="button" size="xs" variant="outline" onClick={() => void refreshRunState()} data-testid="review-guide-run-refresh">
              Refresh status
            </Button>
          </div>
        ) : runState?.status === "failed" ? (
          <div role="status" data-testid="review-guide-run-status" className="flex items-center justify-between gap-2 rounded-md border border-border p-2 text-ui-sm text-destructive">
            <span>Last background guide run failed: {runState.error ?? "unknown error"}</span>
            <Button type="button" size="xs" variant="outline" onClick={() => void refreshRunState()} data-testid="review-guide-run-refresh">
              Refresh status
            </Button>
          </div>
        ) : null}
        {view?.headMoved ? (
          <p role="status" data-testid="review-guide-stale-banner" className="rounded-md border border-border p-2 text-ui-sm text-warning">
            The pull request changed after this guide was written. {stale.size === 0 ? "None of its stops changed." : `${stale.size} stop${stale.size === 1 ? "" : "s"} point${stale.size === 1 ? "s" : ""} at lines that changed and ${stale.size === 1 ? "is" : "are"} marked stale.`}
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="break-words text-ui-sm text-destructive" data-testid="review-guide-error">
            {error}
          </p>
        ) : null}
        {guide ? (
          <div className="space-y-4" data-testid="review-guide" data-head={guide.headSha} data-layer={String(guide.layer)}>
            {guide.layer ? <p className="text-ui-xs text-foreground-subtle">This guide covers this layer of the stack only ({guide.headRefName} onto {guide.baseRefName}).</p> : null}
            <p data-testid="review-guide-summary" className="text-ui-sm">
              {guide.summary}
            </p>
            <section aria-label="Stops">
              <h3 className="text-ui-base font-medium">Read in this order</h3>
              <ol className="mt-1 space-y-2">
                {guide.stops.map((stop, index) => (
                  <li key={stop.id} data-testid="review-guide-stop" data-stop-id={stop.id} data-stale={String(stale.has(stop.id))} className="rounded-md border border-border p-2">
                    <p className="text-ui-sm font-medium">
                      {index + 1}. {stop.title} {stale.has(stop.id) ? <span className="text-warning">· stale</span> : null}
                    </p>
                    <p className="text-ui-xs text-foreground-subtle">
                      {stop.file}:{stop.startLine}
                      {stop.endLine > stop.startLine ? `-${stop.endLine}` : ""}
                    </p>
                    {stop.body ? <p className="mt-1 text-ui-sm">{stop.body}</p> : null}
                    <Excerpt lines={stop.excerpt} />
                  </li>
                ))}
              </ol>
            </section>
            {guide.lookClosely.length > 0 ? (
              <section aria-label="Look closely">
                <h3 className="text-ui-base font-medium">Look closely</h3>
                <ul className="mt-1 space-y-2">
                  {guide.lookClosely.map((call) => (
                    <li key={call.id} data-testid="review-guide-call" data-stop-id={call.id} data-stale={String(stale.has(call.id))} className="rounded-md border border-border p-2">
                      <p className="text-ui-sm font-medium">
                        {call.title} {stale.has(call.id) ? <span className="text-warning">· stale</span> : null}
                      </p>
                      <p className="text-ui-xs text-foreground-subtle">
                        {call.file}:{call.line}
                      </p>
                      {call.body ? <p className="mt-1 text-ui-sm">{call.body}</p> : null}
                      <Excerpt lines={call.excerpt} />
                    </li>
                  ))}
                </ul>
              </section>
            ) : null}
            <section aria-label="Mechanical changes">
              <h3 className="text-ui-base font-medium">Mechanical changes</h3>
              <ul className="mt-1 space-y-2">
                {guide.mechanical.map((group) => (
                  <li key={group.id} data-testid="review-guide-group" className="rounded-md border border-border p-2">
                    <p className="text-ui-sm font-medium">{group.title}</p>
                    {group.body ? <p className="text-ui-sm">{group.body}</p> : null}
                    <p className="text-ui-xs text-foreground-subtle">{group.files.join(", ")}</p>
                  </li>
                ))}
              </ul>
            </section>
            <p className="text-ui-xs text-foreground-subtle" data-testid="review-guide-coverage">
              Covers all {guide.files.length} changed file{guide.files.length === 1 ? "" : "s"}.{" "}
              <span data-testid="review-guide-omitted">
                {guide.omittedResolvedConversations} resolved conversation{guide.omittedResolvedConversations === 1 ? " was" : "s were"} left out.
              </span>
            </p>
          </div>
        ) : view ? (
          <p className="text-ui-sm text-foreground-subtle" data-testid="review-guide-empty">
            There is no guide for this pull request yet.
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={busy} onClick={onClose}>
            Close
          </Button>
          {typeof gitService.startReviewGuideRuns === "function" ? (
            <Button type="button" variant="outline" disabled={busy || loading} data-testid="review-guide-queue-run" onClick={() => void queueSingleRun()}>
              Queue background run
            </Button>
          ) : null}
          {guide ? (
            <Button type="button" variant="outline" disabled={busy || loading} data-testid="review-guide-rewrite" onClick={() => void write(true)}>
              {busy ? "Writing…" : "Rewrite guide"}
            </Button>
          ) : (
            <Button type="button" disabled={busy || loading || !view} data-testid="review-guide-generate" onClick={() => void write(false)}>
              {busy ? "Writing…" : "Write guide"}
            </Button>
          )}
        </DialogFooter>
          </TabsContent>
          ) : null}
        </Tabs>
      </DialogContent>
    </Dialog>
  );
}
