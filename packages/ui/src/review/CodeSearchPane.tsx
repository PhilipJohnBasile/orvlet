// `/codesearch` results (specs/review-feedback.md, section 3): a workspace code search run by the
// host that owns the workspace (the agent's ripgrep), lines grouped by file, a Comment action per
// line that stores a review comment on the task, and a send of the task's open comments.
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { MessageSquarePlusIcon, SearchIcon, SendIcon } from "lucide-react";
import type { OrvletCodeSearchResult } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import type { ArtifactSidePaneTab, CodeSearchArtifactTarget } from "@/artifacts/artifactSidePaneTab.js";
import { useReviewComments } from "@/hooks/useReviewComments.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { selectCommentsToSend } from "@/lib/reviewComments.js";
import { logger } from "@/logger.js";
import { ReviewCommentForm } from "@/review/ReviewCommentForm.js";
import { toastCommentSaved, useOpenReviewComments } from "@/review/reviewCommentsOpener.js";

type Match = Extract<OrvletCodeSearchResult, { ok: true }>["matches"][number];

export function groupMatchesByFile(matches: readonly Match[]): { path: string; lines: Match[] }[] {
  const groups = new Map<string, Match[]>();
  for (const match of matches) {
    const list = groups.get(match.path) ?? [];
    list.push(match);
    groups.set(match.path, list);
  }
  return [...groups.entries()].map(([path, lines]) => ({ path, lines: lines.toSorted((a, b) => a.line - b.line) }));
}

export function CodeSearchPane({ tab, target }: { tab: ArtifactSidePaneTab; target: CodeSearchArtifactTarget }) {
  const fieldId = useId();
  const resolution = useWorkspaceServicesResolution(tab.workspacePath, tab.remoteSessionId ?? null, tab.workspaceIdentity ?? null);
  const agentService = resolution.services.orvletAgentService;
  const remoteSessionId = resolution.remoteSessionId ?? tab.remoteSessionId;
  const comments = useReviewComments({
    taskId: tab.taskId,
    workspacePath: tab.workspacePath,
    ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
    ...(remoteSessionId ? { remoteSessionId } : {}),
  });
  const openComments = useOpenReviewComments();
  const [query, setQuery] = useState(target.query);
  const [regex, setRegex] = useState(false);
  const [ignoreCase, setIgnoreCase] = useState(true);
  const [result, setResult] = useState<OrvletCodeSearchResult | null>(null);
  const [searching, setSearching] = useState(false);
  const [commenting, setCommenting] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  const search = useCallback(
    async (pattern: string) => {
      if (!pattern.trim()) return;
      setSearching(true);
      try {
        setResult(
          await agentService.codeSearch({
            workspacePath: tab.workspacePath,
            ...(tab.workspaceIdentity ? { workspaceIdentity: tab.workspaceIdentity } : {}),
            ...(remoteSessionId ? { remoteSessionId } : {}),
            pattern,
            literal: !regex,
            ignoreCase,
          }),
        );
      } catch (error) {
        logger.warn("[codesearch] search failed", { error: error instanceof Error ? error.message : String(error) });
        setResult({ ok: false, message: "The search could not run on this workspace's host." });
      } finally {
        setSearching(false);
      }
    },
    [agentService, ignoreCase, regex, remoteSessionId, tab.workspaceIdentity, tab.workspacePath],
  );

  useEffect(() => {
    void search(target.query);
    // Runs once for the query the tab was opened with; later searches are explicit.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target.query]);

  const groups = useMemo(() => (result?.ok ? groupMatchesByFile(result.matches) : []), [result]);
  const unsent = selectCommentsToSend(comments.comments, "unsent");

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="code-search-pane">
      <form
        className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2"
        onSubmit={(event) => {
          event.preventDefault();
          void search(query);
        }}
      >
        <label htmlFor={fieldId} className="sr-only">
          Search the code
        </label>
        <Input
          id={fieldId}
          value={query}
          spellCheck={false}
          className="min-w-40 flex-1 font-mono text-ui-base"
          data-testid="code-search-query"
          onChange={(event) => setQuery(event.target.value)}
        />
        <label className="flex items-center gap-1 text-ui-sm text-foreground-subtle">
          <Checkbox checked={regex} onCheckedChange={(value) => setRegex(value === true)} />
          Regular expression
        </label>
        <label className="flex items-center gap-1 text-ui-sm text-foreground-subtle">
          <Checkbox checked={ignoreCase} onCheckedChange={(value) => setIgnoreCase(value === true)} />
          Ignore case
        </label>
        <Button type="submit" size="sm" variant="outline" disabled={searching || !query.trim()} aria-busy={searching || undefined}>
          <SearchIcon className="size-3.5" aria-hidden="true" />
          Search again
        </Button>
        <Button
          type="button"
          size="sm"
          disabled={sending || unsent.length === 0}
          data-testid="code-search-send"
          onClick={async () => {
            setSending(true);
            const count = await comments.send("unsent");
            setSending(false);
            if (count > 0) toast(count === 1 ? "Sent 1 comment to its review chat" : `Sent ${count} comments to their review chats`);
          }}
        >
          <SendIcon className="size-3.5" aria-hidden="true" />
          {unsent.length === 1 ? "Send 1 comment to the agent" : `Send ${unsent.length} comments to the agent`}
        </Button>
      </form>
      <div className="min-h-0 flex-1 overflow-y-auto px-3 py-2" role="status" aria-busy={searching || undefined}>
        {searching && !result ? <p className="text-ui-base text-foreground-subtle">Searching…</p> : null}
        {result && !result.ok ? (
          <p role="alert" className="text-ui-base text-destructive">
            {result.message}
          </p>
        ) : null}
        {result?.ok ? (
          <p className="mb-2 text-ui-sm text-foreground-subtle" data-testid="code-search-summary">
            {`${result.matches.length} matching ${result.matches.length === 1 ? "line" : "lines"} in ${groups.length} ${groups.length === 1 ? "file" : "files"}`}
            {result.truncated ? " (only the first 500 are shown)" : ""}
            {result.secretFilesLeftOut > 0 ? `. Left out ${result.secretFilesLeftOut} files that may contain secrets.` : ""}
          </p>
        ) : null}
        {comments.error ? <p className="mb-2 text-ui-sm text-destructive">{comments.error}</p> : null}
        {groups.map((group) => (
          <section key={group.path} className="mb-3" aria-label={group.path}>
            <h3 className="truncate font-mono text-ui-sm font-medium text-foreground">{group.path}</h3>
            <ul>
              {group.lines.map((match) => {
                const key = `${match.path}:${match.line}`;
                return (
                  <li key={key} className="group/code-line" data-testid="code-search-line">
                    <div className="flex items-start gap-2 rounded px-1 hover:bg-hover">
                      <span className="w-12 shrink-0 text-right font-mono text-ui-sm text-foreground-subtlest">{match.line}</span>
                      <code className="min-w-0 flex-1 whitespace-pre-wrap break-all font-mono text-ui-sm text-foreground">{match.text}</code>
                      {tab.taskId && comments.available ? (
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon-sm"
                          aria-label={`Comment on ${key}`}
                          title="Comment"
                          data-testid="code-search-comment"
                          className="shrink-0 opacity-0 group-hover/code-line:opacity-100 focus-visible:opacity-100"
                          onClick={() => setCommenting(key)}
                        >
                          <MessageSquarePlusIcon className="size-3.5" aria-hidden="true" />
                        </Button>
                      ) : null}
                    </div>
                    {commenting === key ? (
                      <div className="ml-14 mt-1">
                        <ReviewCommentForm
                          onCancel={() => setCommenting(null)}
                          onSave={async (body) => {
                            const saved = await comments.add(
                              { kind: "code", path: match.path, startLine: match.line, endLine: match.line, code: match.text },
                              body,
                            );
                            if (saved) {
                              setCommenting(null);
                              toastCommentSaved(openComments ? () => openComments(tab.taskId) : null);
                            }
                            return Boolean(saved);
                          }}
                        />
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </section>
        ))}
      </div>
    </div>
  );
}
