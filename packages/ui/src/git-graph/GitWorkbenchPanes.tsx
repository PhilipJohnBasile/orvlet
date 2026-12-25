// Revision, Blame and Conflicts views of the Git workbench (specs/git-cli-open.md). Read-only: each
// reads through the workspace's Host Git service and keeps only its last reply.
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { GIT_BLAME_MAX_LINES, type GitBlameLine, type GitConflictState, type RevisionReviewDiff } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { GitGraphCommitChanges } from "./GitGraphCommitDetail.js";
import { getShortHash } from "./GitGraphDisplay.js";

type Read<T> = { status: "idle" } | { status: "loading" } | { status: "loaded"; value: T } | { status: "failed"; message: string };

/** Runs `read` for the latest key only; a late reply for an older key is dropped. */
function useLatestRead<T>(key: string | null, read: (key: string) => Promise<T>): Read<T> {
  const [state, setState] = useState<Read<T>>({ status: "idle" });
  const latest = useRef<string | null>(null);
  const readRef = useRef(read);
  useEffect(() => {
    readRef.current = read;
  }, [read]);
  useEffect(() => {
    latest.current = key;
    if (!key) {
      setState({ status: "idle" });
      return;
    }
    setState({ status: "loading" });
    readRef.current(key).then(
      (value) => {
        if (latest.current === key) setState({ status: "loaded", value });
      },
      (error: unknown) => {
        if (latest.current === key) setState({ status: "failed", message: getErrorMessage(error) });
      },
    );
  }, [key]);
  return state;
}

function ReadStatus({ state, loading }: { state: Read<unknown>; loading: string }) {
  if (state.status === "loading") return <p role="status" className="text-ui-base text-foreground-subtle">{loading}</p>;
  if (state.status === "failed")
    return (
      <p role="alert" className="break-words text-ui-base text-danger">
        {state.message}
      </p>
    );
  return null;
}

/** One commit's changes, or `from..to`. */
export function GitRevisionPane({ workspacePath, workspaceIdentity, initialTarget }: { workspacePath: string; workspaceIdentity?: string; initialTarget?: string }) {
  const { gitService } = useServices();
  const inputId = useId();
  const [draft, setDraft] = useState(initialTarget ?? "");
  const [target, setTarget] = useState<string | null>(initialTarget ?? null);
  const read = useCallback(
    (value: string) => gitService.getRevisionReviewDiff({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), target: value }),
    [gitService, workspaceIdentity, workspacePath],
  );
  const state = useLatestRead<RevisionReviewDiff>(target, read);
  const label = target?.includes("..")
    ? target.split("..").map((part) => getShortHash(part)).join("..")
    : target
      ? getShortHash(target)
      : "";
  return (
    <section aria-label="Revision" data-testid="git-revision-pane" className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft.trim()) setTarget(draft.trim());
        }}
      >
        <label htmlFor={inputId} className="flex min-w-64 flex-1 flex-col gap-1">
          <span>Commit, or two refs as from..to</span>
          <Input id={inputId} value={draft} autoComplete="off" onChange={(event) => setDraft(event.target.value)} />
        </label>
        <Button type="submit" size="sm" variant="outline" disabled={!draft.trim()}>
          Show changes
        </Button>
      </form>
      {target ? (
        <h2 className="font-medium" data-testid="git-revision-target" data-target={target}>
          {target.includes("..") ? `Changes ${label}` : `Commit ${label}`}
        </h2>
      ) : null}
      <ReadStatus state={state} loading="Reading changes…" />
      {state.status === "loaded" ? <GitGraphCommitChanges diff={state.value} /> : null}
    </section>
  );
}

const ONLY_LINES = /has only (\d+) lines?/u;

/** Blame for one file: the first 400 lines. */
export function GitBlamePane({ workspacePath, workspaceIdentity, initialPath }: { workspacePath: string; workspaceIdentity?: string; initialPath?: string }) {
  const { gitService } = useServices();
  const inputId = useId();
  const [draft, setDraft] = useState(initialPath ?? "");
  const [path, setPath] = useState<string | null>(initialPath ?? null);
  const read = useCallback(
    async (value: string): Promise<GitBlameLine[]> => {
      let result = await gitService.getBlame({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), path: value, startLine: 1, endLine: GIT_BLAME_MAX_LINES });
      // Git refuses a range past the end of a shorter file; read exactly its lines.
      const shorter = result.status === "unavailable" ? ONLY_LINES.exec(result.message) : null;
      if (shorter) {
        const lines = Number(shorter[1]);
        if (lines === 0) return [];
        result = await gitService.getBlame({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), path: value, startLine: 1, endLine: lines });
      }
      if (result.status !== "ok") throw new Error(result.message);
      return result.lines;
    },
    [gitService, workspaceIdentity, workspacePath],
  );
  const state = useLatestRead<GitBlameLine[]>(path, read);
  return (
    <section aria-label="Blame" data-testid="git-blame-pane" className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground">
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (draft.trim()) setPath(draft.trim());
        }}
      >
        <label htmlFor={inputId} className="flex min-w-64 flex-1 flex-col gap-1">
          <span>File in this repository</span>
          <Input id={inputId} value={draft} autoComplete="off" onChange={(event) => setDraft(event.target.value)} />
        </label>
        <Button type="submit" size="sm" variant="outline" disabled={!draft.trim()}>
          Show blame
        </Button>
      </form>
      {path ? (
        <h2 className="break-all font-medium" data-testid="git-blame-path" data-path={path}>
          Blame of {path}
        </h2>
      ) : null}
      <ReadStatus state={state} loading="Reading blame…" />
      {state.status === "loaded" ? (
        state.value.length === 0 ? (
          <p>This file is empty.</p>
        ) : (
          <table className="w-full table-fixed border-collapse font-mono text-ui-base" aria-label="Blame lines">
            <tbody>
              {state.value.map((line) => (
                <tr key={line.line} data-blame-line={line.line} data-blame-commit={line.commit} className="border-b border-border align-top">
                  <td className="w-12 pr-2 text-right text-foreground-subtlest">{line.line}</td>
                  <td className="w-20 pr-2 text-foreground-subtle">{line.isUncommitted ? "uncommitted" : getShortHash(line.commit)}</td>
                  <td className="w-40 truncate pr-2 text-foreground-subtle">{line.author}</td>
                  <td className="truncate text-foreground" title={line.summary}>
                    {line.summary}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )
      ) : null}
    </section>
  );
}

/** Files with merge conflicts; resolving them stays in the Review pane's conflict editor. */
export function GitConflictsPane({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const { gitService } = useServices();
  const [refresh, setRefresh] = useState(0);
  const read = useCallback(
    (_key: string): Promise<GitConflictState> => gitService.getConflictState({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) }),
    [gitService, workspaceIdentity, workspacePath],
  );
  const state = useLatestRead<GitConflictState>(`${workspacePath}\0${refresh}`, read);
  return (
    <section aria-label="Conflicts" data-testid="git-conflicts-pane" className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-ui-lg font-medium">Merge conflicts</h2>
        <Button size="sm" variant="outline" onClick={() => setRefresh((value) => value + 1)}>
          Refresh
        </Button>
      </div>
      <ReadStatus state={state} loading="Reading conflicts…" />
      {state.status === "loaded" ? (
        state.value.files.length === 0 ? (
          <p>No files have merge conflicts.</p>
        ) : (
          <>
            <p className="text-foreground-subtle">
              {state.value.operation ? `A ${state.value.operation} is in progress. ` : ""}Resolve each file in the Review pane.
            </p>
            <ul aria-label="Conflicted files" className="flex flex-col gap-1">
              {state.value.files.map((file) => (
                <li key={file.path} className="break-all font-mono" data-conflict-path={file.workspaceRelativePath}>
                  {file.workspaceRelativePath}
                </li>
              ))}
            </ul>
          </>
        )
      ) : null}
    </section>
  );
}
