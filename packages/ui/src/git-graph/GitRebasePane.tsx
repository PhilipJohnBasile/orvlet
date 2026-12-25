import { useCallback, useEffect, useState } from "react";
import { ArrowDownIcon, ArrowUpIcon, GripVerticalIcon } from "lucide-react";
import type { IGitService } from "@orvlet/services";
import {
  computeRebaseOutcomePreview,
  reorderRebaseTodos,
  validateRebasePlan,
  type GitRebaseState,
  type RebasePlan,
  type RebaseTodoAction,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { useGitWorkbenchResource } from "./useGitWorkbenchResource.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

const ACTIONS: Array<{ value: RebaseTodoAction; label: string }> = [
  { value: "pick", label: "Pick" },
  { value: "reword", label: "Reword" },
  { value: "edit", label: "Edit" },
  { value: "squash", label: "Squash" },
  { value: "fixup", label: "Fixup" },
  { value: "drop", label: "Drop" },
];

const loadState = (gitService: IGitService, workspacePath: string, workspaceIdentity?: string) =>
  gitService.getInteractiveRebaseState({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });

/** Visual interactive rebase (specs/visual-interactive-rebase.md). The Host runs `git rebase -i`. */
export function GitRebasePane({ workspacePath, workspaceIdentity, baseCommit }: { workspacePath: string; workspaceIdentity?: string; baseCommit: string | null }) {
  const state = useGitWorkbenchResource<GitRebaseState>(workspacePath, loadState, workspaceIdentity);
  const confirm = useConfirmDialog();
  const [plan, setPlan] = useState<RebasePlan | null>(null);
  const [planError, setPlanError] = useState("");
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const inProgress = state.data && state.data.status !== "idle" && state.data.status !== "completed";

  const loadPlan = useCallback(async () => {
    if (!baseCommit) return;
    setPlanError("");
    setPlan(null);
    try {
      setPlan(await state.gitService.planInteractiveRebase({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), baseCommit }));
    } catch (error) {
      setPlanError(getErrorMessage(error));
    }
  }, [baseCommit, state.gitService, workspaceIdentity, workspacePath]);

  useEffect(() => {
    void loadPlan();
  }, [loadPlan]);

  const validation = plan ? validateRebasePlan(plan.todos) : null;
  const preview = plan ? computeRebaseOutcomePreview(plan.todos) : null;
  const update = (index: number, patch: Partial<RebasePlan["todos"][number]>) =>
    setPlan((current) => current && { ...current, todos: current.todos.map((todo, at) => (at === index ? { ...todo, ...patch } : todo)) });
  const move = (from: number, to: number) =>
    setPlan((current) => current && { ...current, todos: reorderRebaseTodos(current.todos, from, to) });

  const start = async () => {
    if (!plan || !validation?.ok) return;
    const confirmed = await confirm({
      title: `Rewrite ${plan.todos.length} commit${plan.todos.length === 1 ? "" : "s"} on ${plan.branch}?`,
      description: "Orvlet saves the current tip as a backup ref (refs/orvlet/backups/…) first and runs git rebase -i on this Host. Nothing is pushed.",
      confirmLabel: "Start rebase",
      testId: "git-rebase-start-confirm",
    });
    if (!confirmed) return;
    const result = await state.run((gitService) => gitService.startInteractiveRebase({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), plan, confirmed: true }), (next) => next.message);
    if (result) setPlan(null);
  };

  const control = async (action: "continue" | "skip" | "abort") => {
    if (action !== "continue") {
      const confirmed = await confirm({
        title: action === "abort" ? "Abort the rebase?" : "Skip this commit?",
        description:
          action === "abort"
            ? "Git puts the branch back where it was before the rebase started. Changes made during the rebase are discarded."
            : "The current commit is left out of the rewritten history.",
        confirmLabel: action === "abort" ? "Abort rebase" : "Skip commit",
        confirmVariant: "destructive",
        testId: `git-rebase-${action}-confirm`,
      });
      if (!confirmed) return;
    }
    await state.run(
      (gitService) => gitService.controlGitOperation({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), operation: "rebase", action, confirmed: true }),
      (result) => result.message,
    );
  };

  return (
    <section aria-label="Interactive rebase" className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-ui-lg font-medium">Interactive rebase</h2>
        <Button variant="outline" size="sm" disabled={state.loading || state.busy} onClick={() => void state.refresh()}>
          Refresh
        </Button>
      </div>
      {state.error ? <p role="alert" className="break-words text-danger">{state.error}</p> : null}
      {state.notice ? <p role="status" className="break-words text-success">{state.notice}</p> : null}
      {inProgress && state.data ? (
        <div className="flex flex-col gap-2 rounded-lg border border-border bg-card p-3" data-testid="git-rebase-in-progress">
          <p className="font-medium">
            {state.data.status === "conflicts" ? "Rebase stopped on conflicts" : state.data.status === "stopped" ? "Rebase paused" : "Rebase in progress"}
            {state.data.branch ? ` on ${state.data.branch}` : ""} · step {state.data.doneCount} of {state.data.doneCount + state.data.remainingCount}
          </p>
          <p className="break-words text-foreground-subtle">{state.data.message}</p>
          {state.data.conflictedPaths.length > 0 ? (
            <ul aria-label="Conflicted files" className="list-disc pl-5 font-mono text-ui-caption">
              {state.data.conflictedPaths.map((path) => <li key={path}>{path}</li>)}
            </ul>
          ) : null}
          {state.data.backupRef ? <p className="break-all text-ui-caption text-foreground-subtle">Backup: {state.data.backupRef}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={state.busy || state.data.conflictedPaths.length > 0} onClick={() => void control("continue")}>
              Continue
            </Button>
            <Button size="sm" variant="outline" disabled={state.busy} onClick={() => void control("skip")}>
              Skip commit
            </Button>
            <Button size="sm" variant="outline" disabled={state.busy} onClick={() => void control("abort")}>
              Abort
            </Button>
          </div>
        </div>
      ) : null}
      {!inProgress && !baseCommit ? (
        <p className="text-foreground-subtle">Select a commit in the commit graph and choose “Rebase onto this commit” to plan a rebase of the commits after it.</p>
      ) : null}
      {!inProgress && planError ? <p role="alert" className="break-words text-danger">{planError}</p> : null}
      {!inProgress && plan ? (
        <div className="flex flex-col gap-2">
          <p className="text-foreground-subtle">
            {plan.todos.length} commit{plan.todos.length === 1 ? "" : "s"} on {plan.branch} after {plan.baseCommitId.slice(0, 7)}, oldest first. Drag rows or use the arrows to reorder.
          </p>
          <ol aria-label="Rebase plan" className="flex flex-col rounded-lg border border-border">
            {plan.todos.map((todo, index) => (
              <li
                key={todo.commitId}
                data-rebase-commit={todo.commitId}
                draggable
                onDragStart={() => setDragIndex(index)}
                onDragOver={(event) => event.preventDefault()}
                onDrop={() => {
                  if (dragIndex !== null) move(dragIndex, index);
                  setDragIndex(null);
                }}
                className="flex flex-col gap-2 border-b border-border px-3 py-2 last:border-b-0"
              >
                <div className="flex items-center gap-2">
                  <GripVerticalIcon className="size-3.5 shrink-0 cursor-grab text-foreground-subtlest" aria-hidden />
                  <Select value={todo.action} onValueChange={(nextValue) => update(index, { action: nextValue as RebaseTodoAction })}>
<SelectTrigger size="sm" className="h-7" aria-label={`Action for ${todo.shortId}`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
                    {ACTIONS.map((action) => <SelectItem value={action.value} key={action.value}>{action.label}</SelectItem>)}
                  </SelectContent>
</Select>
                  <span className="font-mono text-ui-caption text-foreground-subtle">{todo.shortId}</span>
                  <span className={todo.action === "drop" ? "min-w-0 flex-1 truncate line-through opacity-60" : "min-w-0 flex-1 truncate"}>{todo.subject}</span>
                  <span className="shrink-0 truncate text-ui-caption text-foreground-subtle">{todo.author}</span>
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move ${todo.shortId} up`} disabled={index === 0} onClick={() => move(index, index - 1)}>
                    <ArrowUpIcon className="size-3.5" />
                  </Button>
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={`Move ${todo.shortId} down`} disabled={index === plan.todos.length - 1} onClick={() => move(index, index + 1)}>
                    <ArrowDownIcon className="size-3.5" />
                  </Button>
                </div>
                {todo.action === "reword" || todo.action === "squash" ? (
                  <Textarea
                    aria-label={`New message for ${todo.shortId}`}
                    placeholder={todo.action === "reword" ? "New commit message" : "Optional message for the combined commit"}
                    value={todo.message ?? ""}
                    rows={2}
                    onChange={(event) => update(index, { message: event.target.value })}
                  />
                ) : null}
              </li>
            ))}
          </ol>
          {preview ? (
            <p className="text-ui-caption text-foreground-subtle" data-testid="git-rebase-preview">
              After the rebase: {preview.preservedCommits} kept, {preview.squashedCount} squashed, {preview.droppedCount} dropped, {preview.editedCount} edited or reworded.
            </p>
          ) : null}
          {validation && !validation.ok ? <p role="alert" className="text-warning">{validation.reason}</p> : null}
          <div className="flex gap-2">
            <Button disabled={!validation?.ok || state.busy} onClick={() => void start()}>
              {state.busy ? "Rebasing…" : "Start rebase"}
            </Button>
            <Button variant="outline" disabled={state.busy} onClick={() => void loadPlan()}>
              Reset plan
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
