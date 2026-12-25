import { useState } from "react";
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import {
  CONVENTIONAL_COMMIT_SUBJECT,
  validateCommitSplitCoverage,
  type CommitSplitApplyResult,
  type CommitSplitCommit,
  type CommitSplitPlan,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { useServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

/** Split the working tree into ordered commits (specs/commit-splitting.md). The Host builds them. */
export function GitCommitSplitPane({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const { gitService } = useServices();
  const confirm = useConfirmDialog();
  const [plan, setPlan] = useState<CommitSplitPlan | null>(null);
  const [commits, setCommits] = useState<CommitSplitCommit[]>([]);
  const [verifyCommand, setVerifyCommand] = useState("");
  const [busy, setBusy] = useState<"plan" | "apply" | null>(null);
  const [error, setError] = useState("");
  const [result, setResult] = useState<CommitSplitApplyResult | null>(null);

  const propose = async () => {
    setBusy("plan");
    setError("");
    setResult(null);
    try {
      const next = await gitService.planCommitSplit({ workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
      setPlan(next);
      setCommits(next.commits);
    } catch (failure) {
      setError(getErrorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  const moveFile = (path: string, to: number) =>
    setCommits((current) =>
      current.map((commit, index) => ({
        ...commit,
        files: index === to ? [...commit.files.filter((file) => file !== path), path] : commit.files.filter((file) => file !== path),
      })),
    );
  const moveCommit = (from: number, to: number) =>
    setCommits((current) => {
      const next = [...current];
      const [item] = next.splice(from, 1);
      next.splice(to, 0, item!);
      return next;
    });
  const nonEmpty = commits.filter((commit) => commit.files.length > 0);
  const problem = plan
    ? validateCommitSplitCoverage(plan.files, nonEmpty) ??
      (nonEmpty.some((commit) => !commit.message.trim()) ? "Every commit needs a message." : null)
    : null;

  const apply = async () => {
    if (!plan || problem) return;
    const confirmed = await confirm({
      title: `Create ${nonEmpty.length} commit${nonEmpty.length === 1 ? "" : "s"} on ${plan.branch}?`,
      description: verifyCommand.trim()
        ? `Orvlet builds the commits, then runs "${verifyCommand.trim()}" in a temporary checkout of each one, inside the command sandbox. Your files are not touched. The checkout has no ignored files (such as node_modules), so the command must work in a fresh checkout. The branch moves only if every check passes. Nothing is pushed.`
        : "Orvlet builds the commits from your current files and moves the branch. Your files stay as they are. Nothing is pushed.",
      confirmLabel: "Create commits",
      testId: "git-commit-split-confirm",
    });
    if (!confirmed) return;
    setBusy("apply");
    setError("");
    try {
      const applied = await gitService.applyCommitSplit({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        headCommitId: plan.headCommitId,
        fingerprint: plan.fingerprint,
        commits: nonEmpty,
        ...(verifyCommand.trim() ? { verifyCommand: verifyCommand.trim() } : {}),
        confirmed: true,
      });
      setResult(applied);
      if (applied.status === "committed") setPlan(null);
    } catch (failure) {
      setError(getErrorMessage(failure));
    } finally {
      setBusy(null);
    }
  };

  return (
    <section aria-label="Split changes" className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto bg-background p-4 text-ui-base text-foreground">
      <div className="flex items-center justify-between gap-3">
        <h2 className="text-ui-lg font-medium">Split changes into commits</h2>
        <Button size="sm" variant="outline" disabled={busy !== null} onClick={() => void propose()}>
          {busy === "plan" ? "Asking the model…" : plan ? "Propose again" : "Propose commits"}
        </Button>
      </div>
      <p className="text-ui-caption text-foreground-subtle">
        The current model groups your uncommitted changes into ordered, atomic Conventional Commits. Review and edit the plan; nothing is committed until you confirm.
      </p>
      {error ? <p role="alert" className="break-words text-danger">{error}</p> : null}
      {result ? (
        <div className="flex flex-col gap-1 rounded-lg border border-border bg-card p-3" data-testid="git-commit-split-result" data-status={result.status}>
          <p className={result.status === "committed" ? "text-success" : "text-warning"}>{result.message}</p>
          {result.output ? <pre className="max-h-40 overflow-auto whitespace-pre-wrap font-mono text-ui-caption text-foreground-subtle">{result.output}</pre> : null}
        </div>
      ) : null}
      {plan ? (
        <>
          <ol aria-label="Proposed commits" className="flex flex-col gap-2">
            {commits.map((commit, index) => {
              const subject = commit.message.split("\n")[0] ?? "";
              return (
                <li key={index} className="flex flex-col gap-2 rounded-lg border border-border p-3" data-split-commit={index}>
                  <div className="flex items-center gap-2">
                    <span className="font-medium">Commit {index + 1}</span>
                    {!CONVENTIONAL_COMMIT_SUBJECT.test(subject) ? <span className="text-ui-caption text-warning">not a Conventional Commit subject</span> : null}
                    <span className="flex-1" />
                    <Button size="icon-sm" variant="ghost" aria-label={`Move commit ${index + 1} up`} disabled={index === 0} onClick={() => moveCommit(index, index - 1)}>
                      <ArrowUpIcon className="size-3.5" />
                    </Button>
                    <Button size="icon-sm" variant="ghost" aria-label={`Move commit ${index + 1} down`} disabled={index === commits.length - 1} onClick={() => moveCommit(index, index + 1)}>
                      <ArrowDownIcon className="size-3.5" />
                    </Button>
                  </div>
                  <Textarea
                    aria-label={`Message of commit ${index + 1}`}
                    rows={2}
                    value={commit.message}
                    onChange={(event) =>
                      setCommits((current) => current.map((entry, at) => (at === index ? { ...entry, message: event.target.value } : entry)))
                    }
                  />
                  <ul className="flex flex-col gap-1">
                    {commit.files.map((path) => (
                      <li key={path} className="flex items-center gap-2 font-mono text-ui-caption">
                        <span className="min-w-0 flex-1 truncate">
                          {path} <span className="text-foreground-subtle">({plan.files.find((file) => file.path === path)?.status})</span>
                        </span>
                        <Select value={String(index)} onValueChange={(nextValue) => moveFile(path, Number(nextValue))}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={`Commit for ${path}`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
                          {commits.map((_, at) => (
                            <SelectItem value={String(at)} key={at}>
                              Commit {at + 1}
                            </SelectItem>
                          ))}
                        </SelectContent>
</Select>
                      </li>
                    ))}
                    {commit.files.length === 0 ? <li className="text-ui-caption text-foreground-subtle">No files; this commit is left out.</li> : null}
                  </ul>
                </li>
              );
            })}
          </ol>
          <label className="flex flex-col gap-1">
            <span>Check each commit with (optional)</span>
            <Input aria-label="Check command" placeholder="pnpm typecheck" value={verifyCommand} maxLength={500} onChange={(event) => setVerifyCommand(event.target.value)} />
          </label>
          {problem ? <p role="alert" className="text-warning">{problem}</p> : null}
          <div>
            <Button disabled={busy !== null || Boolean(problem)} onClick={() => void apply()}>
              {busy === "apply" ? "Creating commits…" : `Create ${nonEmpty.length} commit${nonEmpty.length === 1 ? "" : "s"}`}
            </Button>
          </div>
        </>
      ) : null}
    </section>
  );
}
