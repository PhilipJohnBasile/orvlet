// Pull requests of a non-GitHub forge in the Git pane (specs/source-control-forges.md, rows 3031-3035).
// GitHub keeps its own section; this panel serves GitLab, Forgejo/Gitea, Bitbucket, Azure DevOps and GitCafe.
// Every write follows a click on a button that names the action; nothing polls.
import { useCallback, useEffect, useState } from "react";
import type {
  ForgeCapability, ForgeCheck, ForgePullRequest, ForgeRepositoryInfo,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { ForgePullRequestChoice } from "@/git-action-menu/ForgePullRequestChoice.js";
import { Input } from "@/components/ui/input.js";
import { ForgeReferenceTextarea } from "@/forge-references/ForgeReferenceTextarea.js";
import { ForgePullRequestLifecycleBar } from "@/review/ForgePullRequestLifecycleBar.js";
import { toast } from "@/components/ui/toast.js";
import {
  buildPullRequestPrefetchKey,
  sharedForgePullRequestPrefetchCache,
  usePullRequestHoverPrefetch,
} from "@/git-action-menu/pullRequestPrefetchCache.js";
import { ForgePullRequestRestackForm } from "@/git-action-menu/ForgePullRequestRestackForm.js";
import { runOptimisticPullRequestAction } from "@/git-action-menu/optimisticPullRequestAction.js";
import { useServices } from "@/hooks/useServices.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const KIND_NAMES: Record<string, string> = {
  gitlab: "GitLab merge requests", forgejo: "Forgejo pull requests", gitea: "Gitea pull requests",
  bitbucket: "Bitbucket pull requests", "azure-devops": "Azure DevOps pull requests", gitcafe: "GitCafe pull requests", "tanstack-source": "TanStack Source pull requests", "cursor-origin": "Cursor Origin pull requests",
};

export type Mode = null | "edit" | "review" | "line" | "reviewers" | "merge" | "create" | "restack";
type StateFilter = "open" | "merged" | "closed" | "all";

/** A finishing action closes only the form that started it; another form the user opened since stays. */
export function modeAfterAction(current: Mode, started: Mode): Mode {
  return current === started ? null : current;
}

export function useForgeRepository(workspacePath: string, workspaceIdentity?: string) {
  const { gitService } = useServices();
  const [info, setInfo] = useState<{ loading: boolean; value: ForgeRepositoryInfo | null; error: string | null; code: string | null }>(
    { loading: true, value: null, error: null, code: null },
  );
  useEffect(() => {
    let cancelled = false;
    void gitService
      .forgeRepository({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) })
      .then((result) => {
        if (cancelled) return;
        setInfo(result.ok
          ? { loading: false, value: result.value, error: null, code: null }
          : { loading: false, value: null, error: result.error.message, code: result.error.code });
      })
      .catch((error) => { if (!cancelled) setInfo({ loading: false, value: null, error: getErrorMessage(error), code: "failed" }); });
    return () => { cancelled = true; };
  }, [gitService, workspacePath, workspaceIdentity]);
  return info;
}

export function ForgePullRequestPanel({
  workspacePath, workspaceIdentity, info, branchName,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  info: ForgeRepositoryInfo;
  branchName?: string | null;
}) {
  const { gitService } = useServices();
  const settings = useOptionalSettingsSnapshot();
  const offlineMode = settings?.offlineMode === true;
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  const hoverPrefetch = usePullRequestHoverPrefetch(sharedForgePullRequestPrefetchCache, {
    offlineMode,
  });
  const base = { workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) };
  const [filter, setFilter] = useState<StateFilter>("open");
  const [items, setItems] = useState<ForgePullRequest[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [detail, setDetail] = useState<{ pr: ForgePullRequest; actions: ForgeCapability[] } | null>(null);
  const [checks, setChecks] = useState<ForgeCheck[] | null>(null);
  const [mode, setMode] = useState<Mode>(null);
  const [pending, setPending] = useState(false);
  const [text, setText] = useState({ title: "", body: "", path: "", line: "1", reviewers: "", target: "main", source: branchName ?? "" });
  const [note, setNote] = useState("");
  const [decision, setDecision] = useState<"approve" | "request-changes" | "comment">("comment");
  const [method, setMethod] = useState<"merge" | "squash" | "rebase">("merge");

  const loadList = useCallback(async () => {
    const result = await gitService.forgeListPullRequests({ ...base, state: filter });
    if (result.ok) { setItems(result.value); setError(null); } else { setItems([]); setError(result.error.message); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gitService, workspacePath, workspaceIdentity, filter]);

  const loadDetail = useCallback(async (number: number, options?: { force?: boolean }) => {
    const cacheKey = buildPullRequestPrefetchKey(workspaceKey, number);
    if (!options?.force) {
      const prefetched = sharedForgePullRequestPrefetchCache.get(cacheKey);
      if (prefetched) {
        sharedForgePullRequestPrefetchCache.invalidate(cacheKey);
        setDetail({ pr: prefetched.pr, actions: prefetched.actions });
        setText((current) => ({ ...current, title: prefetched.pr.title, body: prefetched.pr.body }));
        setChecks(null);
        return;
      }
    }
    const result = await gitService.forgeGetPullRequest({ ...base, number });
    if (!result.ok) { setError(result.error.message); setDetail(null); return; }
    setDetail({ pr: result.value.pullRequest, actions: result.value.actions });
    setText((current) => ({ ...current, title: result.value.pullRequest.title, body: result.value.pullRequest.body }));
    setChecks(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gitService, workspaceKey, workspacePath, workspaceIdentity]);

  const prefetchRow = useCallback(
    (number: number) => {
      if (offlineMode) return;
      const cacheKey = buildPullRequestPrefetchKey(workspaceKey, number);
      hoverPrefetch.schedule(cacheKey, async () => {
        const result = await gitService.forgeGetPullRequest({ ...base, number });
        if (!result.ok) throw new Error(result.error.message);
        return {
          pr: result.value.pullRequest,
          actions: result.value.actions,
          fetchedAt: Date.now(),
        };
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [gitService, hoverPrefetch, offlineMode, workspaceKey, workspacePath, workspaceIdentity],
  );

  useEffect(() => { void loadList(); }, [loadList]);
  useEffect(() => { if (selected !== null) void loadDetail(selected); else setDetail(null); }, [selected, loadDetail]);

  const act = async (started: Mode, work: () => Promise<{ ok: true; value: { message?: string } | unknown } | { ok: false; error: { message: string } }>, done: string) => {
    setPending(true);
    try {
      const result = await work();
      if (!result.ok) { toast(result.error.message, { variant: "warning" }); return; }
      const value = result.value as { message?: string; url?: string | null } | undefined;
      toast(value?.message ?? done);
      setMode((current) => modeAfterAction(current, started));
      if (started === "review" || started === "line") setNote("");
      sharedForgePullRequestPrefetchCache.invalidateWorkspace(workspaceKey);
      await loadList();
      if (selected !== null) await loadDetail(selected, { force: true });
    } catch (caught) {
      toast(getErrorMessage(caught), { variant: "warning" });
    } finally {
      setPending(false);
    }
  };

  const actOptimistic = async (
    apply: (current: { pr: ForgePullRequest; actions: ForgeCapability[] }) => { pr: ForgePullRequest; actions: ForgeCapability[] },
    work: () => Promise<{ ok: true; value: { message?: string } | unknown } | { ok: false; error: { message: string } }>,
    done: string,
  ) => {
    await runOptimisticPullRequestAction({
      captureSnapshot: () => detail,
      applyOptimistic: () => {
        setDetail((current) => (current ? apply(current) : current));
      },
      execute: async () => {
        const result = await work();
        if (!result.ok) throw new Error(result.error.message);
        return result.value as { message?: string } | undefined;
      },
      commit: (value) => {
        toast(value?.message ?? done);
        sharedForgePullRequestPrefetchCache.invalidateWorkspace(workspaceKey);
        void loadList();
        if (selected !== null) void loadDetail(selected, { force: true });
      },
      rollback: (snapshot) => {
        setDetail(snapshot);
      },
      onPendingChange: setPending,
      onError: (message) => {
        setError(message);
        if (message) toast(message, { variant: "warning" });
      },
      fallbackErrorMessage: "Could not update pull request.",
    });
  };

  const can = (action: ForgeCapability) => detail?.actions.includes(action) ?? false;
  const pr = detail?.pr ?? null;
  const status = info.status;

  return (
    <div className="flex flex-col gap-2" data-testid="forge-pr-section" data-forge-kind={info.kind ?? ""}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="text-ui-md font-medium">{KIND_NAMES[info.kind ?? ""] ?? "Pull requests"}</h3>
        <span className="text-ui-sm text-foreground-subtle" data-testid="forge-pr-auth">
          {info.host}{status ? ` · ${status.method === "cli" ? `${status.cli} login` : status.method.replace("-", " ")}${status.account ? ` · ${status.account}` : ""}` : ""}
        </span>
        <Select value={filter} onValueChange={(nextValue) => { setFilter(nextValue as StateFilter); setSelected(null); }}>
          <SelectTrigger size="sm" className="h-7 ml-auto text-ui-sm" aria-label="Show" data-testid="forge-pr-filter"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="open">Open</SelectItem><SelectItem value="merged">Merged</SelectItem><SelectItem value="closed">Closed</SelectItem><SelectItem value="all">All</SelectItem>
          </SelectContent>
        </Select>
        {info.capabilities.includes("create") ? (
          <Button size="sm" variant="outline" data-testid="forge-pr-new" onClick={() => setMode(mode === "create" ? null : "create")}>New…</Button>
        ) : null}
        <Button size="sm" variant="outline" data-testid="forge-pr-refresh" onClick={() => void loadList()}>Refresh</Button>
      </div>

      {error ? <p className="text-ui-sm text-destructive" data-testid="forge-pr-error">{error}</p> : null}

      {mode === "create" ? (
        <form
          className="flex flex-col gap-1.5 rounded-md border border-border p-2" data-testid="forge-pr-create-form"
          onSubmit={(event) => {
            event.preventDefault();
            void act("create", () => gitService.forgeCreatePullRequest({ ...base, title: text.title, body: text.body, sourceBranch: text.source, targetBranch: text.target }), "Created.");
          }}
        >
          <Input aria-label="Title" placeholder="Title" value={text.title} onChange={(e) => setText({ ...text, title: e.target.value })} data-testid="forge-pr-create-title" />
          <ForgeReferenceTextarea draftKey={`${mode}:${selected}`} workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} aria-label="Description" placeholder="Description" value={text.body} onChange={(e) => setText({ ...text, body: e.target.value })} />
          <div className="flex gap-2">
            <Input aria-label="From branch" value={text.source} onChange={(e) => setText({ ...text, source: e.target.value })} data-testid="forge-pr-create-source" />
            <Input aria-label="Into branch" value={text.target} onChange={(e) => setText({ ...text, target: e.target.value })} data-testid="forge-pr-create-target" />
            <Button type="submit" size="sm" disabled={pending || !text.title.trim() || !text.source.trim()} data-testid="forge-pr-create-submit">Create</Button>
          </div>
        </form>
      ) : null}

      <ul className="flex max-h-40 flex-col overflow-auto" aria-label="Pull requests" data-testid="forge-pr-list">
        {items === null ? <li className="text-ui-sm text-foreground-subtle">Loading…</li> : null}
        {items?.length === 0 && !error ? <li className="text-ui-sm text-foreground-subtle" data-testid="forge-pr-empty">No pull requests.</li> : null}
        {items?.map((item) => {
          const cacheKey = buildPullRequestPrefetchKey(workspaceKey, item.number);
          return (
            <li key={item.number}>
              <button
                type="button" className={`flex w-full gap-2 rounded px-2 py-1 text-left text-ui-sm hover:bg-accent ${selected === item.number ? "bg-accent" : ""}`}
                data-testid="forge-pr-row" data-number={item.number}
                onMouseEnter={() => prefetchRow(item.number)}
                onMouseLeave={() => hoverPrefetch.cancel(cacheKey)}
                onFocus={() => prefetchRow(item.number)}
                onBlur={() => hoverPrefetch.cancel(cacheKey)}
                onClick={() => setSelected(item.number)}
              >
                <span className="text-foreground-subtle">#{item.number}</span>
                <span className="min-w-0 flex-1 truncate">{item.title}</span>
                <span className="text-foreground-subtle">{item.state}</span>
              </button>
            </li>
          );
        })}
      </ul>

      {pr ? (
        <div className="flex flex-col gap-2 rounded-md border border-border p-2" data-testid="forge-pr-detail" data-state={pr.state} data-optimistic-pending={pending ? "true" : undefined}>
          <div className="text-ui-sm">
            <a href={pr.url} target="_blank" rel="noreferrer" className="font-medium underline" data-testid="forge-pr-link">#{pr.number} {pr.title}</a>
            <div className="text-foreground-subtle">
              {pr.sourceBranch} → {pr.targetBranch} · {pr.state}{pr.draft ? " · draft" : ""}{pr.author ? ` · ${pr.author}` : ""}
              {pr.reviewers.length ? ` · reviewers: ${pr.reviewers.join(", ")}` : ""}
            </div>
          </div>
          <div className="flex flex-wrap gap-1.5" data-testid="forge-pr-actions" data-actions={detail?.actions.join(",")}>
            {can("edit") ? <Button size="sm" variant="outline" disabled={pending} data-testid="forge-pr-edit" onClick={() => setMode("edit")}>Edit…</Button> : null}
            {can("approve") || can("request-changes") ? <Button size="sm" variant="outline" data-testid="forge-pr-review" onClick={() => { setDecision(can("approve") ? "approve" : "request-changes"); setMode("review"); }}>Review…</Button> : null}
            {can("line-comment") ? <Button size="sm" variant="outline" data-testid="forge-pr-line" onClick={() => setMode("line")}>Comment on a line…</Button> : null}
            {can("request-reviewers") ? <Button size="sm" variant="outline" data-testid="forge-pr-reviewers" onClick={() => setMode("reviewers")}>Request reviewers…</Button> : null}
            {can("merge") ? <Button size="sm" variant="outline" data-testid="forge-pr-merge" onClick={() => setMode("merge")}>Merge…</Button> : null}
            {can("restack") ? <Button size="sm" variant="outline" data-testid="forge-pr-restack" onClick={() => setMode("restack")}>Restack stack…</Button> : null}
            {can("reopen") ? (
              <Button
                size="sm"
                variant="outline"
                data-testid="forge-pr-reopen"
                disabled={pending}
                onClick={() =>
                  void actOptimistic(
                    (current) => ({ ...current, pr: { ...current.pr, state: "open" } }),
                    () => gitService.forgeReopenPullRequest({ ...base, number: pr.number }),
                    "Reopened.",
                  )
                }
              >
                Reopen
              </Button>
            ) : null}
            {can("checks") ? (
              <Button size="sm" variant="outline" data-testid="forge-pr-checks" disabled={pending} onClick={() => {
                void gitService.forgeGetChecks({ ...base, number: pr.number }).then((result) => {
                  if (result.ok) setChecks(result.value); else toast(result.error.message, { variant: "warning" });
                });
              }}>Checks</Button>
            ) : null}
            {!can("line-comment") ? <span className="self-center text-ui-sm text-foreground-subtle" data-testid="forge-pr-no-line-comments">Line comments are not available here.</span> : null}
          </div>
          <ForgePullRequestLifecycleBar
            pr={pr}
            actions={detail?.actions ?? []}
            pending={pending}
            onRevert={() => void act(null, () => gitService.forgeRevertPullRequest({ ...base, number: pr.number }), "Reverted.")}
            onResolveDiscussion={(discussionId, resolved) =>
              void act(
                null,
                () => gitService.forgeResolveDiscussion({ ...base, number: pr.number, discussionId, resolved }),
                resolved ? "Resolved discussion." : "Reopened discussion.",
              )
            }
            onToggleAllowCollaboration={(allowCollaboration) =>
              void actOptimistic(
                (current) => ({ ...current, pr: { ...current.pr, allowCollaboration } }),
                () => gitService.forgeSetAllowCollaboration({ ...base, number: pr.number, allowCollaboration }),
                allowCollaboration ? "Enabled maintainer edits." : "Disabled maintainer edits.",
              )
            }
          />

          {checks ? (
            <ul className="text-ui-sm" data-testid="forge-pr-checks-list" aria-label="Checks">
              {checks.length === 0 ? <li>No checks reported.</li> : checks.map((check) => <li key={check.name}>{check.name}: {check.state}</li>)}
            </ul>
          ) : null}

          {mode === "edit" ? (
            <form className="flex flex-col gap-1.5" data-testid="forge-pr-edit-form" onSubmit={(event) => {
              event.preventDefault();
              void act("edit", () => gitService.forgeEditPullRequest({ ...base, number: pr.number, title: text.title, body: text.body }), "Saved.");
            }}>
              <Input aria-label="Title" value={text.title} onChange={(e) => setText({ ...text, title: e.target.value })} disabled={pending} data-testid="forge-pr-edit-title" />
              <ForgeReferenceTextarea draftKey={`${mode}:${selected}`} workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} aria-label="Description" value={text.body} onChange={(e) => setText({ ...text, body: e.target.value })} disabled={pending} data-testid="forge-pr-edit-body" />
              <Button type="submit" size="sm" disabled={pending || !text.title.trim()} data-testid="forge-pr-edit-submit">Save changes</Button>
            </form>
          ) : null}

          {mode === "review" ? (
            <form className="flex flex-col gap-1.5" data-testid="forge-pr-review-form" onSubmit={(event) => {
              event.preventDefault();
              void act("review", () => gitService.forgeReviewPullRequest({ ...base, number: pr.number, decision, body: note }), "Sent.");
            }}>
              <ForgePullRequestChoice label="Decision" testId="forge-pr-review-decision" value={decision} onChange={setDecision}
                options={[
                  { value: "approve", label: "Approve", available: can("approve") },
                  { value: "request-changes", label: "Request changes", available: can("request-changes") },
                  { value: "comment", label: "Comment" },
                ]} />
              <ForgeReferenceTextarea draftKey={`${mode}:${selected}`} workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} aria-label="Comment" placeholder="Comment" value={note} onChange={(e) => setNote(e.target.value)} data-testid="forge-pr-review-body" />
              <Button type="submit" size="sm" disabled={pending} data-testid="forge-pr-review-submit">
                {decision === "approve" ? `Approve #${pr.number}` : decision === "request-changes" ? `Request changes on #${pr.number}` : `Comment on #${pr.number}`}
              </Button>
            </form>
          ) : null}

          {mode === "line" ? (
            <form className="flex flex-col gap-1.5" data-testid="forge-pr-line-form" onSubmit={(event) => {
              event.preventDefault();
              if (!pr.headSha) { toast("This pull request has no head commit to comment on.", { variant: "warning" }); return; }
              void act("line", () => gitService.forgeCommentOnLine({ ...base, number: pr.number, path: text.path, line: Number(text.line), body: note, headSha: pr.headSha! }), "Commented.");
            }}>
              <div className="flex gap-2">
                <Input aria-label="File path" placeholder="path/to/file" value={text.path} onChange={(e) => setText({ ...text, path: e.target.value })} data-testid="forge-pr-line-path" />
                <Input aria-label="Line" type="number" min={1} value={text.line} onChange={(e) => setText({ ...text, line: e.target.value })} className="w-20" data-testid="forge-pr-line-number" />
              </div>
              <ForgeReferenceTextarea draftKey={`${mode}:${selected}`} workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} aria-label="Comment" placeholder="Comment" value={note} onChange={(e) => setNote(e.target.value)} data-testid="forge-pr-line-body" />
              <Button type="submit" size="sm" disabled={pending || !text.path.trim() || !note.trim()} data-testid="forge-pr-line-submit">Post line comment</Button>
            </form>
          ) : null}

          {mode === "reviewers" ? (
            <form className="flex gap-2" data-testid="forge-pr-reviewers-form" onSubmit={(event) => {
              event.preventDefault();
              const reviewers = text.reviewers.split(",").map((entry) => entry.trim()).filter(Boolean);
              void act("reviewers", () => gitService.forgeRequestReviewers({ ...base, number: pr.number, reviewers }), "Requested.");
            }}>
              <Input aria-label="Reviewers" placeholder="user1, user2" value={text.reviewers} onChange={(e) => setText({ ...text, reviewers: e.target.value })} data-testid="forge-pr-reviewers-input" />
              <Button type="submit" size="sm" disabled={pending || !text.reviewers.trim()} data-testid="forge-pr-reviewers-submit">Request</Button>
            </form>
          ) : null}

          {mode === "merge" ? (
            <form className="flex items-center gap-2" data-testid="forge-pr-merge-form" onSubmit={(event) => {
              event.preventDefault();
              void act("merge", () => gitService.forgeMergePullRequest({ ...base, number: pr.number, method, ...(pr.headSha ? { headSha: pr.headSha } : {}) }), "Merged.");
            }}>
              <ForgePullRequestChoice label="Merge method" testId="forge-pr-merge-method" value={method} onChange={setMethod}
                options={[{ value: "merge", label: "Merge commit" }, { value: "squash", label: "Squash" }, { value: "rebase", label: "Rebase" }]} />
              <Button type="submit" size="sm" disabled={pending} data-testid="forge-pr-merge-submit">Merge #{pr.number}</Button>
              <span className="text-ui-sm text-foreground-subtle">Only a method the repository allows is accepted.</span>
            </form>
          ) : null}

          {mode === "restack" ? (
            <ForgePullRequestRestackForm
              workspacePath={workspacePath}
              workspaceIdentity={workspaceIdentity}
              defaultStack={String(pr.number)}
              pending={pending}
              onExecuted={(message) => {
                toast(message);
                setMode((current) => modeAfterAction(current, "restack"));
                void loadList();
                void loadDetail(pr.number, { force: true });
              }}
            />
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Shows the forge panel for a non-GitHub remote; otherwise renders the GitHub section it is given. */
export function ForgeAwarePullRequest({
  workspacePath, workspaceIdentity, branchName, fallback,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  branchName?: string | null;
  fallback: React.ReactNode;
}) {
  const info = useForgeRepository(workspacePath, workspaceIdentity);
  if (info.loading) return <p className="px-2 py-1 text-ui-sm text-foreground-subtle">Looking at the remote…</p>;
  if (info.value && info.value.kind && info.value.kind !== "github") {
    return <ForgePullRequestPanel workspacePath={workspacePath} workspaceIdentity={workspaceIdentity} info={info.value} branchName={branchName} />;
  }
  if (info.error && info.code !== "no-remote" && info.code !== "unsupported") {
    return <p className="px-2 py-1 text-ui-sm text-destructive" data-testid="forge-pr-error">{info.error}</p>;
  }
  if (info.code === "unsupported" && info.error && /kind of server/u.test(info.error)) {
    return <p className="px-2 py-1 text-ui-sm" data-testid="forge-pr-choose-kind">{info.error}</p>;
  }
  return <>{fallback}</>;
}
