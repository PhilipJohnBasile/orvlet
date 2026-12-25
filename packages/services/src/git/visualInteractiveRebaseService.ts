// Visual interactive rebase (specs/visual-interactive-rebase.md). Plans come from `git rev-list`,
// the Host writes the todo itself (`pick <full id>` lines) and runs a real `git rebase -i` through
// GIT_SEQUENCE_EDITOR. Git's rebase-merge directory is the only rebase state.
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  REBASE_MAX_COMMITS,
  gitOperationControlRequestSchema,
  gitOperationControlResultSchema,
  gitRebasePlanRequestSchema,
  gitRebaseStartRequestSchema,
  gitRebaseStateRequestSchema,
  gitRebaseStateSchema,
  rebasePlanSchema,
  validateRebasePlan,
  type GitOperationControlRequest,
  type GitRebasePlanRequest,
  type GitRebaseStartRequest,
  type GitRebaseState,
  type GitRebaseStateRequest,
  type RebasePlan,
  type RebaseTodoItem,
} from "@orvlet/shared";
import { gitLocalSuccess, gitLocalText, type GitLocalRepository } from "./gitLocalRepository.js";
import {
  createBackupRef,
  describeGitFailure,
  readConflictedPaths,
  readCurrentBranch,
  readHeadCommit,
  readOperationInProgress,
  requireCleanTree,
  requireNoOperation,
  shellQuote,
} from "./gitOperationState.js";

const WORK_DIRECTORY = "orvlet-rebase";
const BACKUP_MARKER = "orvlet-backup-ref";
/** Git skips launching an editor whose command is ":". */
const NO_EDITOR = { GIT_EDITOR: ":" };

type ResolveRepository = (workspacePath: string) => Promise<GitLocalRepository>;

async function readOptional(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function countTodoLines(text: string | null): number {
  if (!text) return 0;
  return text.split("\n").filter((line) => line.trim() && !line.trim().startsWith("#")).length;
}

function objectIdOrNull(text: string | null): string | null {
  const value = text?.trim() ?? "";
  return /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value) ? value : null;
}

/** Todo lines for a validated plan; reword and squash-with-message amend from a Host-written file. */
export function buildRebaseTodo(todos: readonly RebaseTodoItem[], messageFile: (commitId: string) => string): string {
  const lines: string[] = [];
  for (const todo of todos) {
    const verb = todo.action === "reword" ? "pick" : todo.action;
    lines.push(`${verb} ${todo.commitId}`);
    const amend = todo.action === "reword" || (todo.action === "squash" && todo.message?.trim());
    if (amend) {
      lines.push(`exec git commit --amend --no-verify --allow-empty --quiet -F ${shellQuote(messageFile(todo.commitId))}`);
    }
  }
  return `${lines.join("\n")}\n`;
}

async function readRangeCommits(repository: GitLocalRepository, base: string, head: string) {
  const merges = await repository.run(["rev-list", "--merges", "--count", `${base}..${head}`]);
  gitLocalSuccess(merges, "checking the commit range");
  if (Number(merges.stdout.trim()) > 0) {
    throw new Error("This range contains merge commits. Rebasing it here would flatten them; choose a later base commit.");
  }
  const log = await repository.run(
    ["log", "--reverse", "--no-color", `--max-count=${REBASE_MAX_COMMITS + 1}`, "--format=%H%x00%h%x00%an%x00%s%x1e", `${base}..${head}`],
    1024 * 1024,
  );
  gitLocalSuccess(log, "listing the commits to rebase");
  const records = log.stdout.split("\x1e").map((record) => record.replace(/^\n/u, "")).filter(Boolean);
  if (records.length > REBASE_MAX_COMMITS) {
    throw new Error(`More than ${REBASE_MAX_COMMITS} commits follow this base. Choose a later base commit.`);
  }
  // `--reverse` applies after `--max-count`, so a full page is re-read oldest first only when complete.
  return records.map((record) => {
    const [commitId = "", shortId = "", author = "", subject = ""] = record.split("\0");
    return { commitId, shortId, author: gitLocalText(author).slice(0, 256), subject: gitLocalText(subject).slice(0, 1024) };
  });
}

export function createInteractiveRebaseService(options: { resolve: ResolveRepository }) {
  async function readState(repository: GitLocalRepository, message?: string): Promise<GitRebaseState> {
    const operation = await readOperationInProgress(repository.gitDirectory);
    const branch = await readCurrentBranch(repository.run);
    const head = await repository.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    const headCommitId = head.exitCode === 0 ? objectIdOrNull(head.stdout) : null;
    if (operation !== "rebase") {
      await rm(join(repository.gitDirectory, WORK_DIRECTORY), { recursive: true, force: true });
      return gitRebaseStateSchema.parse({
        status: message ? "completed" : "idle",
        branch,
        headCommitId,
        ontoCommitId: null,
        originalHeadCommitId: null,
        stoppedCommitId: null,
        doneCount: 0,
        remainingCount: 0,
        conflictedPaths: [],
        backupRef: null,
        message: message ?? "No rebase is in progress.",
      });
    }
    const directory = (await readOptional(join(repository.gitDirectory, "rebase-merge", "done"))) !== null
      ? join(repository.gitDirectory, "rebase-merge")
      : join(repository.gitDirectory, "rebase-apply");
    const done = await readOptional(join(directory, "done"));
    const todo = await readOptional(join(directory, "git-rebase-todo"));
    const stopped = objectIdOrNull(await readOptional(join(directory, "stopped-sha")));
    const headName = (await readOptional(join(directory, "head-name")))?.trim() ?? "";
    const conflictedPaths = await readConflictedPaths(repository.run);
    const lastDone = (done ?? "").trim().split("\n").filter((line) => line.trim() && !line.startsWith("#")).at(-1) ?? "";
    const shortStopped = stopped ? stopped.slice(0, 7) : "the current step";
    let status: GitRebaseState["status"] = "in-progress";
    let text = message ?? "A rebase is in progress.";
    if (conflictedPaths.length > 0) {
      status = "conflicts";
      text = `Rebase stopped on conflicts in ${conflictedPaths.length} file${conflictedPaths.length === 1 ? "" : "s"} while applying ${shortStopped}. Resolve them in the Git pane's conflict view, mark them resolved, then Continue.`;
    } else if (/^e(dit)?\s/u.test(lastDone)) {
      status = "stopped";
      text = `Rebase stopped at ${shortStopped} for editing. Amend the commit if you want, then Continue.`;
    } else if (/^(x|exec)\s/u.test(lastDone) || stopped) {
      status = "stopped";
      text = message ?? "Rebase stopped at a step that did not finish. Continue to retry it, or Abort.";
    }
    return gitRebaseStateSchema.parse({
      status,
      branch: headName.startsWith("refs/heads/") ? headName.slice("refs/heads/".length) : branch,
      headCommitId,
      ontoCommitId: objectIdOrNull(await readOptional(join(directory, "onto"))),
      originalHeadCommitId: objectIdOrNull(await readOptional(join(directory, "orig-head"))),
      stoppedCommitId: stopped,
      doneCount: countTodoLines(done),
      remainingCount: countTodoLines(todo),
      conflictedPaths: conflictedPaths.slice(0, 1_000),
      backupRef: (await readOptional(join(directory, BACKUP_MARKER)))?.trim() || null,
      message: text.slice(0, 4096),
    });
  }

  async function planInteractiveRebase(input: GitRebasePlanRequest): Promise<RebasePlan> {
    const request = gitRebasePlanRequestSchema.parse(input);
    const repository = await options.resolve(request.workspacePath);
    const branch = await readCurrentBranch(repository.run);
    if (!branch) throw new Error("Check out a branch first; interactive rebase needs a branch, not a detached HEAD.");
    const head = await readHeadCommit(repository.run);
    const ancestor = await repository.run(["merge-base", "--is-ancestor", request.baseCommit, head]);
    if (ancestor.exitCode === 1) throw new Error("The selected commit is not an ancestor of the current branch.");
    gitLocalSuccess(ancestor, "checking the selected base commit");
    const commits = await readRangeCommits(repository, request.baseCommit, head);
    if (commits.length === 0) throw new Error("There are no commits after the selected commit on this branch.");
    return rebasePlanSchema.parse({
      branch,
      baseCommitId: request.baseCommit,
      headCommitId: head,
      todos: commits.map((commit) => ({ ...commit, action: "pick" })),
    });
  }

  async function startInteractiveRebase(input: GitRebaseStartRequest): Promise<GitRebaseState> {
    const { workspacePath, plan } = gitRebaseStartRequestSchema.parse(input);
    const structure = validateRebasePlan(plan.todos);
    if (!structure.ok) throw new Error(structure.reason);
    const repository = await options.resolve(workspacePath);
    await requireNoOperation(repository.gitDirectory);
    const branch = await readCurrentBranch(repository.run);
    const head = await readHeadCommit(repository.run);
    if (branch !== plan.branch || head !== plan.headCommitId) {
      throw new Error("The branch moved since this plan was made. Refresh the plan and try again.");
    }
    await requireCleanTree(repository.run, "rewriting history");
    const range = await readRangeCommits(repository, plan.baseCommitId, head);
    const expected = new Set(range.map((commit) => commit.commitId));
    const planned = plan.todos.map((todo) => todo.commitId);
    if (planned.length !== expected.size || planned.some((id) => !expected.has(id))) {
      throw new Error("The plan does not list exactly the commits after the base. Refresh the plan.");
    }
    const workDirectory = join(repository.gitDirectory, WORK_DIRECTORY);
    await rm(workDirectory, { recursive: true, force: true });
    await mkdir(workDirectory, { recursive: true });
    const messageFile = (commitId: string) => join(workDirectory, `${commitId}.msg`);
    for (const todo of plan.todos) {
      if (todo.message?.trim() && (todo.action === "reword" || todo.action === "squash")) {
        await writeFile(messageFile(todo.commitId), `${todo.message.trim()}\n`, "utf8");
      }
    }
    const todoFile = join(workDirectory, "todo");
    await writeFile(todoFile, buildRebaseTodo(plan.todos, messageFile), "utf8");
    const backupRef = await createBackupRef(repository.run, "rebase", head);
    const result = await repository.run(
      ["-c", "rebase.updateRefs=false", "-c", "rebase.autoSquash=false", "-c", "rebase.missingCommitsCheck=ignore",
        "rebase", "--interactive", "--no-autosquash", plan.baseCommitId],
      1024 * 1024,
      { ...NO_EDITOR, GIT_SEQUENCE_EDITOR: `cp ${shellQuote(todoFile)}` },
    );
    if (result.timedOut || result.outputTruncated) gitLocalSuccess(result, "running the rebase");
    const inProgress = (await readOperationInProgress(repository.gitDirectory)) === "rebase";
    if (inProgress) {
      await writeFile(join(repository.gitDirectory, "rebase-merge", BACKUP_MARKER), `${backupRef}\n`, "utf8").catch(() => {});
      return await readState(repository, result.exitCode === 0 ? undefined : describeGitFailure(result.stderr, result.stdout));
    }
    if (result.exitCode !== 0) {
      throw new Error(`Git could not run the rebase. ${describeGitFailure(result.stderr, result.stdout)} Backup: ${backupRef}.`);
    }
    return await readState(repository, `Rebase finished. The previous tip is saved as ${backupRef}.`);
  }

  async function getInteractiveRebaseState(input: GitRebaseStateRequest): Promise<GitRebaseState> {
    const { workspacePath } = gitRebaseStateRequestSchema.parse(input);
    return await readState(await options.resolve(workspacePath));
  }

  async function controlGitOperation(input: GitOperationControlRequest) {
    const request = gitOperationControlRequestSchema.parse(input);
    const repository = await options.resolve(request.workspacePath);
    const current = await readOperationInProgress(repository.gitDirectory);
    if (current !== request.operation) {
      throw new Error(current ? `A ${current} is in progress, not a ${request.operation}.` : `No ${request.operation} is in progress.`);
    }
    if (request.action === "continue" && (await readConflictedPaths(repository.run)).length > 0) {
      throw new Error("Resolve and mark every conflicted file first.");
    }
    const result = await repository.run([request.operation, `--${request.action}`], 1024 * 1024, NO_EDITOR);
    if (result.timedOut || result.outputTruncated) gitLocalSuccess(result, `running ${request.operation} --${request.action}`);
    const after = await readOperationInProgress(repository.gitDirectory);
    const conflictedPaths = after ? await readConflictedPaths(repository.run) : [];
    const head = await repository.run(["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
    const failure = result.exitCode === 0 ? "" : describeGitFailure(result.stderr, result.stdout);
    const status = !after
      ? request.action === "abort" ? "aborted" : "completed"
      : conflictedPaths.length > 0 ? "conflicts" : "stopped";
    if (!after && result.exitCode !== 0) throw new Error(`Git could not ${request.action} the ${request.operation}. ${failure}`);
    if (!after) await rm(join(repository.gitDirectory, WORK_DIRECTORY), { recursive: true, force: true });
    const message =
      status === "aborted" ? `The ${request.operation} was aborted and the branch is back where it started.`
      : status === "completed" ? `The ${request.operation} finished.`
      : status === "conflicts" ? `Git stopped on conflicts in ${conflictedPaths.length} file${conflictedPaths.length === 1 ? "" : "s"}. Resolve them, then Continue.`
      : failure || `The ${request.operation} stopped. Continue when ready, or Abort.`;
    return gitOperationControlResultSchema.parse({
      operation: request.operation,
      status,
      headCommitId: head.exitCode === 0 ? objectIdOrNull(head.stdout) : null,
      conflictedPaths: conflictedPaths.slice(0, 1_000),
      message: message.slice(0, 4096),
    });
  }

  return { planInteractiveRebase, startInteractiveRebase, getInteractiveRebaseState, controlGitOperation };
}
export type InteractiveRebaseService = ReturnType<typeof createInteractiveRebaseService>;
