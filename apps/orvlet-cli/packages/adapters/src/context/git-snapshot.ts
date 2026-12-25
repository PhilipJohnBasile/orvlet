// The agent's Git context (branch, status, recent commits) for each session. Every call is hardened
// at `read` (specs/git-hardening.md): a downloaded repository's fsmonitor, filters, hooks, textconv
// or `gpg.program` (through `log.showSignature` on a signed commit) never run, and inherited `GIT_*`
// variables are not passed on.
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import type { EnvInfo } from "@orvlet/contracts";
import { privateStateGuardedLaunch } from "@orvlet/shared/command-sandbox-spawn";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";

const DEFAULT_GIT_COMMAND_TIMEOUT_MS = 3000;
const DEFAULT_COMMAND_MAX_BUFFER_BYTES = 1024 * 1024;
const GIT_STATUS_NOT_REPO = "not_repo" as const;
const GIT_STATUS_CLEAN = "clean" as const;
const GIT_STATUS_DIRTY = "dirty" as const;
const MAX_RECENT_COMMITS = 5;
const DEFAULT_MAIN_BRANCH_CANDIDATES = ["main", "master"] as const;
const MAX_GIT_STATUS_CONTEXT_CHARS = 2000;

interface GitCommandResult {
  code: number;
  stderr: string;
  stdout: string;
}

export async function resolveGitSnapshot(workingDirectory: string): Promise<Partial<EnvInfo>> {
  const insideWorkTree = await readTrimmedGitOutput(
    ["rev-parse", "--is-inside-work-tree"],
    workingDirectory,
  );
  if (insideWorkTree !== "true") {
    return {
      isGitRepository: false,
      gitStatus: GIT_STATUS_NOT_REPO,
    };
  }

  const gitBranch = await resolveGitBranch(workingDirectory);
  const gitMainBranch = await resolveMainBranch(workingDirectory);
  const gitUser = await resolveGitUser(workingDirectory);
  const statusOutput = await readGitOutput(
    ["status", "--short"],
    workingDirectory,
  );
  const gitStatusLines = splitGitStatusForContext(statusOutput?.trim() ?? "");
  const recentCommitOutput = await readGitOutput(
    ["log", "--no-show-signature", "--oneline", "-n", String(MAX_RECENT_COMMITS)],
    workingDirectory,
  );
  const recentCommits = splitNonEmptyLines(recentCommitOutput).slice(0, MAX_RECENT_COMMITS);

  return {
    isGitRepository: true,
    gitBranch,
    gitMainBranch,
    gitUser,
    gitStatus: gitStatusLines.length > 0 ? GIT_STATUS_DIRTY : GIT_STATUS_CLEAN,
    gitStatusLines,
    recentCommits,
  };
}

async function resolveGitBranch(workingDirectory: string): Promise<string | undefined> {
  const branch = await readTrimmedGitOutput(
    ["rev-parse", "--abbrev-ref", "HEAD"],
    workingDirectory,
  );
  return branch || "HEAD";
}

async function resolveMainBranch(workingDirectory: string): Promise<string | undefined> {
  const remoteHead = await readTrimmedGitOutput(
    ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
    workingDirectory,
  );
  const originHeadBranch = remoteHead?.replace(/^origin\//, "");
  const candidates = originHeadBranch
    ? [originHeadBranch, ...DEFAULT_MAIN_BRANCH_CANDIDATES]
    : [...DEFAULT_MAIN_BRANCH_CANDIDATES];

  for (const candidate of candidates) {
    if (
      await gitCommandSucceeds(
        ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`],
        workingDirectory,
      )
    ) {
      return candidate;
    }
  }

  return "main";
}

async function resolveGitUser(workingDirectory: string): Promise<string | undefined> {
  return readTrimmedGitOutput(["config", "user.name"], workingDirectory);
}

async function gitCommandSucceeds(args: string[], workingDirectory: string): Promise<boolean> {
  const result = await execGitNoThrow(args, workingDirectory);
  return result.code === 0;
}

async function readTrimmedGitOutput(
  args: string[],
  workingDirectory: string,
): Promise<string | undefined> {
  const output = await readGitOutput(args, workingDirectory);
  const trimmed = output?.trim();
  return trimmed ? trimmed : undefined;
}

async function readGitOutput(
  args: string[],
  workingDirectory: string,
): Promise<string> {
  const result = await execGitNoThrow(args, workingDirectory);
  return result.stdout;
}

async function execGitNoThrow(
  args: string[],
  workingDirectory: string,
): Promise<GitCommandResult> {
  try {
    const result = await runHardenedGit(workingDirectory, args, {
      trust: "read",
      timeoutMs: DEFAULT_GIT_COMMAND_TIMEOUT_MS,
      maxOutputBytes: DEFAULT_COMMAND_MAX_BUFFER_BYTES,
      // Under the private-state guard on macOS (specs/command-sandbox.md): repository configuration
      // can name programs Git runs, and none of them may reach Orvlet's private state.
      wrap: (file, planned) =>
        privateStateGuardedLaunch(file, planned, {
          subject: "Git",
          offline: currentOfflineModeState()?.isOffline() === true,
        }),
    });
    if (result.exitCode !== 0 || result.abnormal) {
      // A failed command is dropped: unreliable error output never reaches provider-visible context.
      return { code: typeof result.exitCode === "number" && result.exitCode !== 0 ? result.exitCode : 1, stderr: "", stdout: "" };
    }
    return { code: 0, stderr: outputToString(result.stderr), stdout: outputToString(result.stdout) };
  } catch {
    return { code: 1, stderr: "", stdout: "" };
  }
}

function outputToString(output: Buffer | string | undefined): string {
  if (typeof output === "string") {
    return output;
  }
  return output?.toString("utf8") ?? "";
}

function splitGitStatusForContext(status: string): string[] {
  if (status.length === 0) {
    return [];
  }

  const boundedStatus =
    status.length > MAX_GIT_STATUS_CONTEXT_CHARS
      ? `${status.substring(0, MAX_GIT_STATUS_CONTEXT_CHARS)}
... (status output clipped at 2,000 characters; invoke \`git status\` via ${gitStatusToolName()} to view the full listing)`
      : status;

  // with the up CLI Keep in consistency: git status Only by 2k Cut the characters, not cut according to the number of articles in the document, avoid provider-visible prompt The shape moves.
  return boundedStatus.split(/\r?\n/u).filter((line) => line.length > 0);
}

function gitStatusToolName(): "Bash" {
  return "Bash";
}

function splitNonEmptyLines(value: string | undefined): string[] {
  if (!value) {
    return [];
  }

  return value
    .split(/\r?\n/u)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);
}
