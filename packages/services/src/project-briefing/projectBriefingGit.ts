// Git at read trust for project briefings (specs/project-briefing.md, "Git at read trust"): the Git
// program from an absolute PATH entry, no inherited GIT_* variables, no user or system
// configuration, and command-line configuration that switches off every program a repository could
// name (hooks, fsmonitor, signature verification, external diff, pagers, protocols, credentials).
// Only commands that never refresh the index or touch the working tree run. The same pattern as the
// workspace snapshot helper (apps/orvlet-cli/.../workspace-snapshot.ts).
import { execFile } from "node:child_process";
import { redactSecretTextWithCount } from "@orvlet/shared/secret-text-redaction";
import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, isAbsolute, join } from "node:path";
import {
  PROJECT_BRIEFING_MAX_BRANCHES,
  PROJECT_BRIEFING_MAX_COMMITS,
  PROJECT_BRIEFING_MAX_FILES_PER_COMMIT,
  PROJECT_BRIEFING_MAX_WORKTREES,
  PROJECT_BRIEFING_MAX_SOURCE_EXCERPTS,
  PROJECT_BRIEFING_SOURCE_EXCERPT_CHARS,
  changedDocs,
  isDocumentationPath,
  type ProjectBriefingSourceExcerpt,
  type ProjectBriefingBranch,
  type ProjectBriefingCommit,
  type ProjectBriefingGit,
  type ProjectBriefingWorktree,
} from "@orvlet/shared/project-briefing";

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_OUTPUT = 2 * 1024 * 1024;
const GIT_SOURCE_DIFF_MAX_OUTPUT = 256 * 1024;
const SOURCE_EXTENSIONS = /\.(?:c|cc|cpp|cs|css|go|h|hpp|html|java|js|jsx|kt|m|mjs|mm|php|py|rb|rs|scss|sh|swift|toml|ts|tsx|vue|xml|yaml|yml)$/iu;
const SENSITIVE_PATH = /(?:^|\/)(?:\.env(?:\.[^/]*)?|secrets?|credentials?|private|certificates?)(?:$|\/)|(?:^|\/)(?:id_rsa|id_ed25519|[^/]+\.(?:pem|key|p12|pfx))$/iu;
const SOURCE_PATH_MAX_CHARS = 1_000;
const GIT_NOT_FOUND = "Git was not found.";

/** Configuration of every briefing Git call, passed through GIT_CONFIG_COUNT (highest precedence). */
export const READ_TRUST_GIT_CONFIG: ReadonlyArray<readonly [string, string]> = [
  ["core.hooksPath", "/dev/null"],
  ["core.fsmonitor", "false"],
  ["log.showSignature", "false"],
  ["core.pager", "cat"],
  ["diff.external", ""],
  ["protocol.allow", "never"],
  ["credential.helper", ""],
  ["core.sshCommand", "false"],
  ["submodule.recurse", "false"],
  ["core.quotePath", "false"],
];

/** The environment of a briefing Git call: no inherited GIT_* variable, no user or system config. */
export function readTrustGitEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const base: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(env)) {
    if (!key.startsWith("GIT_")) base[key] = value;
  }
  const config: NodeJS.ProcessEnv = { GIT_CONFIG_COUNT: String(READ_TRUST_GIT_CONFIG.length) };
  READ_TRUST_GIT_CONFIG.forEach(([key, value], index) => {
    config[`GIT_CONFIG_KEY_${index}`] = key;
    config[`GIT_CONFIG_VALUE_${index}`] = value;
  });
  return {
    ...base,
    ...config,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_PAGER: "cat",
    LC_ALL: "C",
  };
}

/** The Git program on the first absolute PATH entry that has one; relative entries are ignored. */
export async function resolveReadTrustGit(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  for (const entry of (env.PATH ?? "").split(delimiter)) {
    if (!entry || !isAbsolute(entry)) continue;
    const candidate = join(entry, "git");
    try {
      await access(candidate, constants.X_OK);
      if ((await stat(candidate)).isFile()) return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

export interface GitRunResult {
  code: number;
  stdout: string;
  error?: string;
}

export type BriefingGitRunner = (cwd: string, args: readonly string[]) => Promise<GitRunResult>;

/** Runs Git at read trust; never throws (a failure is a non-zero code with a short reason). */
export function createReadTrustGitRunner(env: NodeJS.ProcessEnv = process.env): BriefingGitRunner {
  let program: Promise<string | null> | undefined;
  return async (cwd, args) => {
    program ??= resolveReadTrustGit(env);
    const git = await program;
    if (!git) return { code: -1, stdout: "", error: GIT_NOT_FOUND };
    return new Promise((resolve) => {
      execFile(
        git,
        ["--no-pager", ...args],
        { cwd, env: readTrustGitEnv(env), encoding: "utf8", maxBuffer: args.includes("show") ? GIT_SOURCE_DIFF_MAX_OUTPUT : GIT_MAX_OUTPUT, timeout: GIT_TIMEOUT_MS, windowsHide: true },
        (error, stdout, stderr) => {
          if (!error) {
            resolve({ code: 0, stdout });
            return;
          }
          const code = typeof (error as { code?: unknown }).code === "number" ? ((error as { code: number }).code) : -1;
          const reason = String(stderr || error.message).trim().split("\n").at(-1) ?? "failed";
          resolve({ code, stdout: String(stdout ?? ""), error: reason.slice(0, 200) });
        },
      );
    });
  };
}

const RECORD = "\u001e";
const FIELD = "\u001f";

export function parseBriefingLog(output: string): ProjectBriefingCommit[] {
  const commits: ProjectBriefingCommit[] = [];
  for (const record of output.split(RECORD)) {
    const lines = record.split("\n");
    const header = lines.shift()?.split(FIELD);
    if (!header || header.length < 4) continue;
    const [hash, author, seconds, ...subject] = header;
    const time = Number(seconds) * 1000;
    if (!hash || !/^[0-9a-f]{7,64}$/u.test(hash) || !Number.isFinite(time)) continue;
    const files = lines.map((line) => line.trim()).filter(Boolean);
    commits.push({
      hash,
      author: author ?? "",
      time,
      subject: subject.join(FIELD),
      files: files.slice(0, PROJECT_BRIEFING_MAX_FILES_PER_COMMIT),
      filesOmitted: Math.max(0, files.length - PROJECT_BRIEFING_MAX_FILES_PER_COMMIT),
    });
  }
  return commits;
}

export function parseBriefingBranches(output: string, current: string | null, since: number): ProjectBriefingBranch[] {
  const branches: ProjectBriefingBranch[] = [];
  for (const line of output.split("\n")) {
    const [name, seconds, ...subject] = line.split(FIELD);
    const time = Number(seconds) * 1000;
    if (!name || !Number.isFinite(time) || time < since) continue;
    branches.push({ name, time, subject: subject.join(FIELD), current: name === current });
  }
  return branches;
}

export function parseBriefingWorktrees(output: string): ProjectBriefingWorktree[] {
  const worktrees: ProjectBriefingWorktree[] = [];
  let current: ProjectBriefingWorktree | null = null;
  for (const line of output.split("\n")) {
    if (line.startsWith("worktree ")) {
      current = { path: line.slice("worktree ".length), branch: null };
      worktrees.push(current);
    } else if (line.startsWith("branch ") && current) {
      current.branch = line.slice("branch ".length).replace(/^refs\/heads\//u, "");
    }
  }
  return worktrees;
}

function changedTextKind(path: string): "source" | "documentation" | null {
  const hasControlCharacter = [...path].some((character) => {
    const code = character.charCodeAt(0);
    return code < 0x20 || code === 0x7f;
  });
  if (!path || path.length > SOURCE_PATH_MAX_CHARS || hasControlCharacter || path.startsWith("/") || path.includes("\\")) return null;
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  if (SENSITIVE_PATH.test(path)) return null;
  if (isDocumentationPath(path)) return "documentation";
  return SOURCE_EXTENSIONS.test(path) ? "source" : null;
}

async function collectSourceExcerpts(
  run: BriefingGitRunner,
  cwd: string,
  commits: readonly ProjectBriefingCommit[],
): Promise<{ excerpts: ProjectBriefingSourceExcerpt[]; omitted: number; failed: number }> {
  const candidates = new Map<string, { commitHash: string; kind: "source" | "documentation" }>();
  for (const commit of commits) {
    for (const path of commit.files) {
      const kind = changedTextKind(path);
      if (kind && !candidates.has(path)) candidates.set(path, { commitHash: commit.hash, kind });
    }
  }
  const selected = [...candidates.entries()].slice(0, PROJECT_BRIEFING_MAX_SOURCE_EXCERPTS);
  const excerpts: ProjectBriefingSourceExcerpt[] = [];
  let failed = 0;
  for (const [path, candidate] of selected) {
    const read = await run(cwd, [
      "--literal-pathspecs",
      "show",
      "--format=",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--unified=3",
      candidate.commitHash,
      "--",
      path,
    ]);
    if (read.code !== 0 || !read.stdout || read.stdout.includes("\u0000")) {
      failed += 1;
      continue;
    }
    const safe = redactSecretTextWithCount(read.stdout);
    const text = safe.text.slice(0, PROJECT_BRIEFING_SOURCE_EXCERPT_CHARS).trimEnd();
    if (!text) continue;
    excerpts.push({
      path,
      commitHash: candidate.commitHash,
      kind: candidate.kind,
      text,
      truncated: safe.text.length > text.length,
      redactions: safe.redactions,
    });
  }
  return { excerpts, omitted: Math.max(0, candidates.size - excerpts.length), failed };
}

/** The Git facts of a briefing. Each section fails on its own. */
export async function collectBriefingGit(run: BriefingGitRunner, cwd: string, since: number): Promise<ProjectBriefingGit> {
  const inside = await run(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    // A Host without Git must not claim the folder is not a repository.
    if (inside.error === GIT_NOT_FOUND) return { available: false, reason: "Git was not found on the Host of this project." };
    return { available: false, reason: "This project is not a Git repository." };
  }
  const errors: string[] = [];
  const head = await run(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const branchName = head.code === 0 ? head.stdout.trim() : "";
  const branch = branchName && branchName !== "HEAD" ? branchName : null;

  const log = await run(cwd, [
    "log",
    `--since=@${Math.floor(since / 1000)}`,
    "--no-show-signature",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--name-only",
    `--max-count=${PROJECT_BRIEFING_MAX_COMMITS + 1}`,
    `--format=${RECORD}%H${FIELD}%an${FIELD}%at${FIELD}%s`,
  ]);
  let commits: ProjectBriefingCommit[] = [];
  // A new repository without commits has no HEAD to log: no commits, not an error.
  if (log.code === 0) commits = parseBriefingLog(log.stdout);
  else if (!/does not have any commits|unknown revision/u.test(log.error ?? "")) errors.push(`commits (${log.error ?? "failed"})`);
  const commitsOmitted = Math.max(0, commits.length - PROJECT_BRIEFING_MAX_COMMITS);
  commits = commits.slice(0, PROJECT_BRIEFING_MAX_COMMITS);

  const refs = await run(cwd, [
    "for-each-ref",
    "refs/heads",
    "--sort=-committerdate",
    "--count=500",
    `--format=%(refname:short)${FIELD}%(committerdate:unix)${FIELD}%(subject)`,
  ]);
  let branches: ProjectBriefingBranch[] = [];
  if (refs.code === 0) branches = parseBriefingBranches(refs.stdout, branch, since);
  else errors.push(`branches (${refs.error ?? "failed"})`);

  const trees = await run(cwd, ["worktree", "list", "--porcelain"]);
  let worktrees: ProjectBriefingWorktree[] = [];
  if (trees.code === 0) worktrees = parseBriefingWorktrees(trees.stdout);
  else errors.push(`worktrees (${trees.error ?? "failed"})`);

  const docs = changedDocs(commits);
  const sourceExcerpts = await collectSourceExcerpts(run, cwd, commits);
  return {
    available: true,
    branch,
    commits,
    commitsOmitted,
    branches: branches.slice(0, PROJECT_BRIEFING_MAX_BRANCHES),
    branchesOmitted: Math.max(0, branches.length - PROJECT_BRIEFING_MAX_BRANCHES),
    worktrees: worktrees.slice(0, PROJECT_BRIEFING_MAX_WORKTREES),
    worktreesOmitted: Math.max(0, worktrees.length - PROJECT_BRIEFING_MAX_WORKTREES),
    docs: docs.docs,
    docsOmitted: docs.omitted,
    sourceExcerpts: sourceExcerpts.excerpts,
    sourceExcerptsOmitted: sourceExcerpts.omitted,
    errors: sourceExcerpts.failed > 0 ? [...errors, "some source/documentation patches were unreadable or non-text"] : errors,
  };
}
