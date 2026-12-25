// Per-hunk and per-line stage / unstage / revert for one file in the Review pane
// (specs/review-and-diff.md). The Host recomputes and verifies every patch; this component only names hunks.
import { useEffect, useMemo, useState } from "react";
import { parseGitFilePatch, type GitDiffFilePatch, type GitDiffHunk, type GitHunkAction } from "@orvlet/shared";
import { KeepBothButton } from "@/GitPane/KeepBothButton.js";
import { CheckIcon, ListChecksIcon, MessageSquareIcon, MinusIcon, PlusIcon, Undo2Icon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  countChangedLines,
  toHunkSelection,
  useGitHunkActionRunner,
  type GitHunkActionContext,
} from "@/GitPane/hunkActions.js";
import { computeHunkKeepKeys } from "@/GitPane/reviewKeeps.js";

export type { GitHunkActionContext } from "@/GitPane/hunkActions.js";

type HunkLoadState =
  | { status: "loading" }
  | { status: "ready"; file: GitDiffFilePatch | null }
  | { status: "error"; message: string };

/** Keep triage for this file's hunks (specs/review-and-diff.md, "Keep triage"). */
export interface GitPaneHunkKeep {
  keptKeys: ReadonlySet<string>;
  onToggle: (hunkKey: string, fileHunkKeys: readonly string[]) => void;
  /** Hunk the J shortcut asked to bring into view. */
  focusHunkKey: string | null;
  onFocused: () => void;
}

/** "Ask agent" on a hunk; `send` is absent when the pane has no task. */
export interface GitPaneHunkAsk {
  send?: (hunk: GitDiffHunk, question: string) => Promise<boolean>;
}

/** Keep, Ask agent and read-only-scope patch, passed together by the Review pane. */
export interface GitPaneHunkExtras {
  keep?: GitPaneHunkKeep | undefined;
  ask?: GitPaneHunkAsk | undefined;
  readOnlyPatch?: string | null | undefined;
}

export function GitPaneHunks({
  context,
  revision,
  codeFontSizePx,
  keep,
  ask,
  readOnlyPatch,
}: {
  keep?: GitPaneHunkKeep | undefined;
  ask?: GitPaneHunkAsk | undefined;
  /** Read-only scope: hunks come from this patch and only Keep and Ask agent are offered. */
  readOnlyPatch?: string | null | undefined;
  context: GitHunkActionContext;
  /** Changes whenever the pane refreshes, so hunks are re-read from the Host. */
  revision: number;
  codeFontSizePx: number;
}) {
  const { gitService } = useServices();
  const { intl } = useOrvletIntl();
  const runAction = useGitHunkActionRunner();
  const [state, setState] = useState<HunkLoadState>({ status: "loading" });
  const [busy, setBusy] = useState(false);
  const [lineSelection, setLineSelection] = useState<{ hunkIndex: number; indices: Set<number> } | null>(
    null,
  );
  const { workspacePath, workspaceIdentity, path, source } = context;
  const [hunkKeys, setHunkKeys] = useState<string[]>([]);
  const [asking, setAsking] = useState<{ index: number; question: string } | null>(null);
  const triageOnly = readOnlyPatch !== undefined;

  useEffect(() => {
    if (triageOnly) {
      setState({ status: "ready", file: readOnlyPatch ? parseGitFilePatch(readOnlyPatch) : null });
      return undefined;
    }
    let disposed = false;
    setState({ status: "loading" });
    setLineSelection(null);
    gitService
      .getDiffHunks({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        path,
        source,
      })
      .then((result) => {
        if (disposed) return;
        setState(
          result.status === "ok"
            ? { status: "ready", file: result.file }
            : { status: "error", message: result.message },
        );
      })
      .catch((error: unknown) => {
        if (disposed) return;
        setState({ status: "error", message: error instanceof Error ? error.message : String(error) });
      });
    return () => {
      disposed = true;
    };
  }, [gitService, path, readOnlyPatch, revision, source, triageOnly, workspaceIdentity, workspacePath]);

  const hunks = state.status === "ready" ? (state.file?.hunks ?? []) : [];
  useEffect(() => {
    let disposed = false;
    if (state.status !== "ready") {
      setHunkKeys([]);
      return undefined;
    }
    void computeHunkKeepKeys(path, state.file?.hunks ?? []).then((keys) => {
      if (!disposed) setHunkKeys(keys);
    });
    return () => {
      disposed = true;
    };
  }, [path, state]);

  const focusHunkKey = keep?.focusHunkKey ?? null;
  const onFocused = keep?.onFocused;
  useEffect(() => {
    if (!focusHunkKey || !hunkKeys.includes(focusHunkKey)) return;
    const element = [...document.querySelectorAll<HTMLElement>("[data-hunk-key]")].find(
      (candidate) => candidate.dataset.hunkKey === focusHunkKey && candidate.dataset.hunkPath === path,
    );
    if (!element) return;
    element.scrollIntoView({ block: "center" });
    element.focus({ preventScroll: true });
    onFocused?.();
  }, [focusHunkKey, hunkKeys, onFocused, path]);

  const actions = useMemo<GitHunkAction[]>(
    () => (triageOnly ? [] : source === "staged" ? ["unstage"] : ["stage", "revert"]),
    [source, triageOnly],
  );

  const run = async (action: GitHunkAction, hunk: GitDiffHunk, indices?: Set<number>) => {
    setBusy(true);
    try {
      const count = indices ? indices.size : countChangedLines(hunk);
      const result = await runAction(context, action, [toHunkSelection(hunk, indices ? [...indices] : undefined)], count);
      if (result?.status === "applied") {
        setLineSelection(null);
      }
    } finally {
      setBusy(false);
    }
  };

  if (state.status === "loading") {
    return (
      <div className="px-3 py-1.5 text-ui-sm text-foreground-subtle" data-testid="git-hunks-loading">
        {intl.formatMessage({ id: "git.hunk.loading" })}
      </div>
    );
  }
  if (state.status === "error") {
    return (
      <div className="px-3 py-1.5 text-ui-sm text-foreground-subtle" data-testid="git-hunks-unavailable">
        {intl.formatMessage({ id: "git.hunk.unavailable" }, { message: state.message })}
      </div>
    );
  }
  if (hunks.length === 0) {
    return null;
  }

  const actionLabel = (action: GitHunkAction, selected: boolean) =>
    intl.formatMessage({
      id: selected
        ? action === "stage"
          ? "git.hunk.stageSelected"
          : action === "unstage"
            ? "git.hunk.unstageSelected"
            : "git.hunk.revertSelected"
        : action === "stage"
          ? "git.hunk.stage"
          : action === "unstage"
            ? "git.hunk.unstage"
            : "git.hunk.revert",
    });
  const actionIcon = (action: GitHunkAction) =>
    action === "stage" ? <PlusIcon /> : action === "unstage" ? <MinusIcon /> : <Undo2Icon />;

  return (
    <div className="flex flex-col border-b border-border" data-testid="git-hunks">
      {hunks.map((hunk, hunkIndex) => {
        const selecting = lineSelection?.hunkIndex === hunkIndex ? lineSelection : null;
        const start = hunk.newStart;
        const end = hunk.newStart + Math.max(hunk.newLines, 1) - 1;
        const added = hunk.lines.filter((line) => line.kind === "add").length;
        const removed = hunk.lines.filter((line) => line.kind === "remove").length;
        const hunkKey = hunkKeys[hunkIndex];
        const isKept = Boolean(keep && hunkKey && keep.keptKeys.has(hunkKey));
        return (
          <div
            key={hunk.fingerprint + hunkIndex}
            className="flex flex-col"
            data-testid="git-hunk"
            data-hunk-key={hunkKey}
            data-hunk-path={path}
            data-hunk-kept={isKept ? "true" : "false"}
            tabIndex={-1}
          >
            <div className="flex min-h-7 flex-wrap items-center gap-x-2 gap-y-0.5 px-3 py-0.5 hover:bg-surface-hover">
              <span className="shrink-0 text-ui-sm text-foreground-subtle">
                {hunk.newLines === 0
                  ? intl.formatMessage({ id: "git.hunk.headerEmpty" }, { start })
                  : intl.formatMessage({ id: "git.hunk.header" }, { start, end })}
              </span>
              {hunk.section ? (
                <span className="min-w-0 truncate font-mono text-ui-sm text-foreground-subtlest">{hunk.section}</span>
              ) : null}
              <span className="shrink-0 text-ui-sm">
                <span className="text-diff-added">+{added}</span>
                <span className="ml-1.5 text-diff-removed">-{removed}</span>
              </span>
              <span className="flex-1" />
              {selecting ? (
                <>
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    onClick={() => setLineSelection(null)}
                  >
                    {intl.formatMessage({ id: "git.hunk.cancelSelection" })}
                  </Button>
                  {actions.map((action) => (
                    <Button
                      key={action}
                      type="button"
                      size="sm"
                      variant={action === "revert" ? "ghost" : "secondary"}
                      disabled={busy || selecting.indices.size === 0}
                      data-testid={`git-hunk-${action}-selected`}
                      onClick={() => void run(action, hunk, selecting.indices)}
                    >
                      {actionIcon(action)}
                      {actionLabel(action, true)}
                    </Button>
                  ))}
                </>
              ) : (
                <>
                  {triageOnly ? null : <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={busy}
                    title={intl.formatMessage({ id: "git.hunk.selectLinesTitle" })}
                    data-testid="git-hunk-select-lines"
                    onClick={() => setLineSelection({ hunkIndex, indices: new Set() })}
                  >
                    <ListChecksIcon />
                    {intl.formatMessage({ id: "git.hunk.selectLines" })}
                  </Button>}
                  {keep && hunkKey ? (
                    <Button
                      type="button"
                      size="sm"
                      variant={isKept ? "secondary" : "ghost"}
                      aria-pressed={isKept}
                      title={intl.formatMessage({ id: isKept ? "git.hunk.unkeepTitle" : "git.hunk.keepTitle" })}
                      data-testid="git-hunk-keep"
                      onClick={() => keep.onToggle(hunkKey, hunkKeys)}
                    >
                      <CheckIcon />
                      {intl.formatMessage({ id: isKept ? "git.hunk.kept" : "git.hunk.keep" })}
                      {isKept ? (
                        <span className="text-foreground-subtle">{intl.formatMessage({ id: "git.hunk.undoKeep" })}</span>
                      ) : null}
                    </Button>
                  ) : null}
                  {ask ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={!ask.send}
                      title={intl.formatMessage({ id: ask.send ? "git.hunk.askTitle" : "git.hunk.askNoTask" })}
                      data-testid="git-hunk-ask"
                      onClick={() => setAsking({ index: hunkIndex, question: "" })}
                    >
                      <MessageSquareIcon />
                      {intl.formatMessage({ id: "git.hunk.ask" })}
                    </Button>
                  ) : null}
                  {!triageOnly && source === "unstaged" && removed > 0 ? <KeepBothButton busy={busy} onKeepBoth={() => void run("keepBoth", hunk)} /> : null}
                  {actions.map((action) => (
                    <Button
                      key={action}
                      type="button"
                      size="sm"
                      variant={action === "revert" ? "ghost" : "secondary"}
                      disabled={busy}
                      title={intl.formatMessage({
                        id:
                          action === "stage"
                            ? "git.hunk.stageTitle"
                            : action === "unstage"
                              ? "git.hunk.unstageTitle"
                              : "git.hunk.revertTitle",
                      })}
                      data-testid={`git-hunk-${action}`}
                      onClick={() => void run(action, hunk)}
                    >
                      {actionIcon(action)}
                      {actionLabel(action, false)}
                    </Button>
                  ))}
                </>
              )}
            </div>
            {asking?.index === hunkIndex && ask?.send ? (
              <form
                className="flex items-center gap-2 px-3 pb-1.5"
                data-testid="git-hunk-ask-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  const question = asking.question.trim();
                  if (!question || !ask.send) return;
                  void ask.send(hunk, question).then((sent) => {
                    if (sent) setAsking(null);
                  });
                }}
              >
                <Input
                  autoFocus
                  value={asking.question}
                  placeholder={intl.formatMessage({ id: "git.hunk.askPlaceholder" })}
                  aria-label={intl.formatMessage({ id: "git.hunk.askPlaceholder" })}
                  data-testid="git-hunk-ask-input"
                  onChange={(event) => setAsking({ index: hunkIndex, question: event.target.value })}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setAsking(null);
                  }}
                />
                <Button type="submit" size="sm" variant="secondary" disabled={!asking.question.trim()} data-testid="git-hunk-ask-send">
                  {intl.formatMessage({ id: "git.hunk.askSend" })}
                </Button>
                <Button type="button" size="sm" variant="ghost" onClick={() => setAsking(null)}>
                  {intl.formatMessage({ id: "git.hunk.cancelSelection" })}
                </Button>
              </form>
            ) : null}
            {selecting ? (
              <div
                className="overflow-x-auto bg-surface/40 py-1 font-mono"
                style={{ fontSize: `${codeFontSizePx}px` }}
                data-testid="git-hunk-lines"
              >
                {hunk.lines.map((line, lineIndex) => {
                  const changed = line.kind !== "context";
                  const checked = selecting.indices.has(lineIndex);
                  return (
                    <label
                      key={lineIndex}
                      className={cn(
                        "flex min-w-max items-center gap-2 px-3 leading-5",
                        line.kind === "add" && "bg-diff-added/10",
                        line.kind === "remove" && "bg-diff-removed/10",
                        changed && "cursor-pointer",
                      )}
                    >
                      {changed ? (
                        <Checkbox
                          checked={checked}
                          aria-label={`${line.kind === "add" ? "+" : "-"}${line.text}`}
                          onCheckedChange={(next) =>
                            setLineSelection((current) => {
                              if (!current || current.hunkIndex !== hunkIndex) return current;
                              const indices = new Set(current.indices);
                              if (next) indices.add(lineIndex);
                              else indices.delete(lineIndex);
                              return { hunkIndex, indices };
                            })
                          }
                        />
                      ) : (
                        <span className="size-4 shrink-0" />
                      )}
                      <span
                        className={cn(
                          "w-3 shrink-0 select-none",
                          line.kind === "add" && "text-diff-added",
                          line.kind === "remove" && "text-diff-removed",
                        )}
                      >
                        {line.kind === "add" ? "+" : line.kind === "remove" ? "-" : " "}
                      </span>
                      <span className="whitespace-pre text-foreground">{line.text || " "}</span>
                    </label>
                  );
                })}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
