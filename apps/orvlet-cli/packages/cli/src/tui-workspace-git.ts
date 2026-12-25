import { execFile } from "node:child_process";
import type { TuiGitStatus } from "@orvlet/contracts";
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";

/** Passed to an injected runner; the default runner always uses the hardened, absolute Git. */
const GIT_PROGRAM_NAME = "git";
const GIT_BRANCH_ARGS = ["symbolic-ref", "--quiet", "--short", "HEAD"];
const DEFAULT_GIT_TIMEOUT_MS = 750;
const DEFAULT_GIT_OUTPUT_LIMIT_BYTES = 512;
const DETACHED_HEAD_LABEL = "HEAD";

type GitCommandResult = {
  exitCode: number | null;
  stdout: string;
};

type GitCommandRunner = (
  file: string,
  args: string[],
  options: {
    maxOutputBytes: number;
    timeoutMs: number;
  },
) => Promise<GitCommandResult>;

export async function resolveWorkspaceGitBranch(options: {
  maxOutputBytes?: number;
  runCommand?: GitCommandRunner;
  timeoutMs?: number;
  workspaceDirectory: string;
}): Promise<string | undefined> {
  const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_GIT_OUTPUT_LIMIT_BYTES;
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS;
  const runCommand = options.runCommand ?? runGitCommand;
  const result = await runCommand(
    GIT_PROGRAM_NAME,
    ["-C", options.workspaceDirectory, ...GIT_BRANCH_ARGS],
    {
      maxOutputBytes,
      timeoutMs,
    },
  ).catch(() => ({ exitCode: -1, stdout: "" }));

  if (result.exitCode !== 0) return undefined;

  const branch = result.stdout.trim().split(/\r?\n/, 1)[0]?.trim();
  if (!branch || branch === DETACHED_HEAD_LABEL) return undefined;
  return branch;
}

/** Reads the branch hardened at `read` (specs/git-hardening.md); `-C <dir>` becomes the directory. */
async function runGitCommand(
  _file: string,
  args: string[],
  options: {
    maxOutputBytes: number;
    timeoutMs: number;
  },
): Promise<GitCommandResult> {
  const directory = args[0] === "-C" && args[1] ? args[1] : process.cwd();
  const rest = args[0] === "-C" ? args.slice(2) : args;
  const result = await runHardenedGit(directory, rest, {
    trust: "read",
    maxOutputBytes: options.maxOutputBytes,
    timeoutMs: options.timeoutMs,
  }).catch(() => null);
  if (!result || result.abnormal) return { exitCode: -1, stdout: result?.stdout ?? "" };
  return { exitCode: result.exitCode, stdout: result.stdout };
}

// ---------------------------------------------------------------------------------------------
// Status line Git facts (specs/tui.md, "Status line": the `changes` and `pr` items)
// ---------------------------------------------------------------------------------------------

const STATUS_GIT_TIMEOUT_MS = 2_000;
const STATUS_GIT_OUTPUT_BYTES = 8_192;
const GH_TIMEOUT_MS = 8_000;
const GH_OUTPUT_BYTES = 1_048_576;

type GhRunner = (
  args: string[],
  options: { cwd: string; timeoutMs: number; maxOutputBytes: number; signal?: AbortSignal },
) => Promise<{ exitCode: number | null; stdout: string }>;

async function git(directory: string, args: string[], signal?: AbortSignal): Promise<string | undefined> {
  if (signal?.aborted) return undefined;
  const result = await runHardenedGit(directory, args, {
    trust: "read",
    maxOutputBytes: STATUS_GIT_OUTPUT_BYTES,
    timeoutMs: STATUS_GIT_TIMEOUT_MS,
  }).catch(() => null);
  if (!result || result.abnormal || result.exitCode !== 0) return undefined;
  return result.stdout.trim();
}

/** `3 files changed, 42 insertions(+), 7 deletions(-)` from `git diff --shortstat`. */
export function parseShortstat(text: string): TuiGitStatus["changes"] {
  const files = /(\d+) files? changed/u.exec(text);
  if (!files) return { files: 0, added: 0, removed: 0 };
  return {
    files: Number(files[1]),
    added: Number(/(\d+) insertions?\(\+\)/u.exec(text)?.[1] ?? 0),
    removed: Number(/(\d+) deletions?\(-\)/u.exec(text)?.[1] ?? 0),
  };
}

/**
 * What this checkout changed on its branch: the working tree compared with the merge-base of HEAD and
 * the base branch (`origin/HEAD`, else `main` or `master`). On the base branch itself that is the
 * uncommitted change. Untracked files are not counted. No network, no output beyond three numbers.
 */
export async function resolveBranchChanges(
  directory: string,
  signal?: AbortSignal,
): Promise<TuiGitStatus["changes"]> {
  let base: string | undefined = await git(directory, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"], signal);
  for (const candidate of base ? [] : ["main", "master"]) {
    if (await git(directory, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${candidate}^{commit}`], signal)) {
      base = candidate;
      break;
    }
  }
  const mergeBase = base ? await git(directory, ["merge-base", "HEAD", "--end-of-options", base].filter((word) => word !== "--end-of-options"), signal) : undefined;
  const head = await git(directory, ["rev-parse", "--verify", "--quiet", "HEAD"], signal);
  if (!head) return undefined;
  const from = mergeBase && mergeBase !== head ? mergeBase : head;
  const stat = await git(directory, ["diff", "--shortstat", from], signal);
  return stat === undefined ? undefined : parseShortstat(stat);
}

type CheckRollupEntry = { status?: string; conclusion?: string; state?: string };

/** passing / failing / pending from the check runs and statuses `gh pr view` reports; undefined when there are none. */
export function summarizeChecks(rollup: unknown): NonNullable<TuiGitStatus["pullRequest"]>["checks"] {
  if (!Array.isArray(rollup) || rollup.length === 0) return undefined;
  let pending = false;
  for (const entry of rollup as CheckRollupEntry[]) {
    const conclusion = (entry.conclusion ?? "").toUpperCase();
    const state = (entry.state ?? "").toUpperCase();
    if (["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(conclusion) || ["FAILURE", "ERROR"].includes(state)) return "failing";
    if ((entry.status && entry.status.toUpperCase() !== "COMPLETED") || ["PENDING", "EXPECTED"].includes(state)) pending = true;
  }
  return pending ? "pending" : "passing";
}

export function parsePullRequestView(stdout: string): TuiGitStatus["pullRequest"] {
  let value: unknown;
  try {
    value = JSON.parse(stdout);
  } catch {
    return undefined;
  }
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const number = record.number;
  if (typeof number !== "number" || !Number.isInteger(number) || number <= 0) return undefined;
  const rawState = typeof record.state === "string" ? record.state.toUpperCase() : "";
  const state = rawState === "MERGED" ? "merged" : rawState === "CLOSED" ? "closed" : rawState === "OPEN" ? (record.isDraft === true ? "draft" : "open") : undefined;
  if (!state) return undefined;
  const review = typeof record.reviewDecision === "string" ? record.reviewDecision.toUpperCase() : "";
  const checks = summarizeChecks(record.statusCheckRollup);
  return {
    number,
    state,
    ...(checks ? { checks } : {}),
    ...(review === "APPROVED" ? { review: "approved" as const } : review === "CHANGES_REQUESTED" ? { review: "changes-requested" as const } : review === "REVIEW_REQUIRED" ? { review: "review-required" as const } : {}),
  };
}

const defaultGhRunner: GhRunner = (args, options) =>
  new Promise((resolve) => {
    execFile(
      "gh",
      args,
      {
        cwd: options.cwd,
        timeout: options.timeoutMs,
        maxBuffer: options.maxOutputBytes,
        signal: options.signal,
        env: { ...process.env, GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_PAGER: "cat", NO_COLOR: "1", CLICOLOR: "0" },
      },
      (error, stdout) => {
        const code = (error as { code?: unknown } | null)?.code;
        resolve({ exitCode: error ? (typeof code === "number" ? code : -1) : 0, stdout: String(stdout ?? "") });
      },
    );
  });

/**
 * The status line's Git facts for this checkout. The pull request comes from the user's own GitHub CLI
 * (`gh pr view` for the checked-out branch) with one attempt and a 8-second limit; a missing `gh`, no
 * pull request, no sign-in or no network leaves the item out. Offline mode blocks `gh` like any child.
 */
export async function resolveWorkspaceGitStatus(options: {
  workspaceDirectory: string;
  pullRequest: boolean;
  signal?: AbortSignal;
  runGh?: GhRunner;
}): Promise<TuiGitStatus> {
  const { workspaceDirectory, signal } = options;
  const branch = await resolveWorkspaceGitBranch({ workspaceDirectory });
  if (!branch || signal?.aborted) return branch ? { branch } : {};
  const changes = await resolveBranchChanges(workspaceDirectory, signal).catch(() => undefined);
  let pullRequest: TuiGitStatus["pullRequest"];
  if (options.pullRequest && !signal?.aborted) {
    const view = await (options.runGh ?? defaultGhRunner)(
      ["pr", "view", "--json", "number,state,isDraft,reviewDecision,statusCheckRollup"],
      { cwd: workspaceDirectory, timeoutMs: GH_TIMEOUT_MS, maxOutputBytes: GH_OUTPUT_BYTES, ...(signal ? { signal } : {}) },
    ).catch(() => ({ exitCode: -1, stdout: "" }));
    if (view.exitCode === 0) pullRequest = parsePullRequestView(view.stdout);
  }
  return { branch, ...(changes ? { changes } : {}), ...(pullRequest ? { pullRequest } : {}) };
}
