import { createHash } from "node:crypto";
// /review [branch|commit|range] (specs/multi-agent-commands.md, "/review"): resolves the target on the
// Host that owns the workspace and returns per-file patches. Read-only: rev-parse, merge-base and
// diff; nothing is fetched and nothing is written.
import {
  parseRevisionTarget,
  REVISION_REVIEW_MAX_DIFF_BYTES,
  type RevisionReviewDiff,
  type RevisionReviewFile,
  type RevisionReviewFileKind,
  type RevisionReviewRequest,
} from "@orvlet/shared";
import type { GitCommandExecutionResult, GitCommandProvider } from "./providers/gitCommandProvider.js";

const TIMEOUT_MS = 60_000;
/** Git's well-known empty tree, the base of a root commit. */
async function emptyTree(run: Run): Promise<string> {
  const format = await run(["rev-parse", "--show-object-format"]);
  if (format.exitCode !== 0 || !["sha1", "sha256"].includes(format.stdout.trim())) {
    throw new RevisionReviewError("Git could not determine the repository object format.");
  }
  return createHash(format.stdout.trim()).update("tree 0\0").digest("hex");
}
export const FULL_COMMIT = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;
/**
 * Settings a user's Git configuration could otherwise change. Review scopes read what the
 * repository recorded, not how one checkout prefers to render diffs.
 */
const REVIEW_DIFF_CONFIG = [
  "-c",
  "diff.relative=false",
  "-c",
  "diff.suppressBlankEmpty=false",
] as const;
const REVIEW_DIFF_FLAGS = [
  "diff",
  "--find-renames",
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--submodule=short",
  "--ignore-submodules=none",
  "--src-prefix=a/",
  "--dst-prefix=b/",
] as const;

export class RevisionReviewError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RevisionReviewError";
  }
}

export type Run = (args: string[], options?: { maxOutputBytes?: number }) => Promise<GitCommandExecutionResult>;

export function failure(result: GitCommandExecutionResult): string {
  if (result.timedOut) return "Git timed out.";
  return result.stderr.trim().split("\n")[0] || `Git exited with code ${result.exitCode ?? "unknown"}.`;
}

export async function verifyCommit(run: Run, rev: string): Promise<string | null> {
  const result = await run(["rev-parse", "--verify", "--quiet", "--end-of-options", `${rev}^{commit}`]);
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

export async function requireCommit(run: Run, rev: string): Promise<string> {
  const commit = await verifyCommit(run, rev);
  if (!commit) throw new RevisionReviewError(`"${rev}" is not a branch or commit in this repository.`);
  return commit;
}

async function isBranch(run: Run, rev: string): Promise<boolean> {
  for (const ref of [`refs/heads/${rev}`, `refs/remotes/${rev}`]) {
    const result = await run(["show-ref", "--verify", "--quiet", ref]);
    if (result.exitCode === 0) return true;
  }
  return false;
}

export async function upstreamOfHead(run: Run): Promise<string | null> {
  const result = await run(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]);
  return result.exitCode === 0 && result.stdout.trim() ? result.stdout.trim() : null;
}

/** `origin/HEAD`'s target, else `main`, else `master` (local or on origin). */
export async function defaultBranch(run: Run): Promise<string | null> {
  const originHead = await run(["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"]);
  if (originHead.exitCode === 0 && originHead.stdout.trim()) return originHead.stdout.trim();
  for (const candidate of ["main", "master", "origin/main", "origin/master"]) {
    if (await verifyCommit(run, candidate)) return candidate;
  }
  return null;
}

async function mergeBase(run: Run, left: string, right: string): Promise<string> {
  const result = await run(["merge-base", left, right]);
  if (result.exitCode !== 0 || !result.stdout.trim()) {
    throw new RevisionReviewError(`${left} and ${right} have no common history.`);
  }
  return result.stdout.trim();
}

async function subjectOf(run: Run, commit: string): Promise<string> {
  const result = await run(["-c", "log.showSignature=false", "log", "-1", "--no-notes", "--no-show-signature", "--format=%<(60,trunc)%s", commit], { maxOutputBytes: 4096 });
  const subject = result.exitCode === 0 ? result.stdout.trim() : "";
  return subject.length > 60 ? `${subject.slice(0, 59)}…` : subject;
}

interface Resolved {
  label: string;
  baseRef: string;
  headRef: string;
  base: string;
  head: string;
}

async function resolveTarget(run: Run, target: string | undefined): Promise<Resolved> {
  const parsed = parseRevisionTarget(target);
  if (!parsed.ok) throw new RevisionReviewError(parsed.message);
  const spec = parsed.target;
  if (spec.kind === "current") {
    const head = await requireCommit(run, "HEAD");
    const branchResult = await run(["rev-parse", "--abbrev-ref", "HEAD"]);
    const branch = branchResult.exitCode === 0 ? branchResult.stdout.trim() : "HEAD";
    const upstream = await upstreamOfHead(run);
    const fallback = await defaultBranch(run);
    const baseRef = upstream ?? (fallback && fallback !== branch ? fallback : null);
    if (!baseRef) {
      throw new RevisionReviewError(
        "Nothing to compare the current branch with: it has no upstream and there is no other default branch. Name a branch, commit or range, for example /review HEAD~3..HEAD.",
      );
    }
    const base = await mergeBase(run, baseRef, head);
    return { label: `changes on ${branch} since ${baseRef}`, baseRef, headRef: branch, base, head };
  }
  if (spec.kind === "range") {
    const left = await requireCommit(run, spec.left);
    const head = await requireCommit(run, spec.right);
    const base = spec.mergeBase ? await mergeBase(run, left, head) : left;
    return {
      label: `changes in ${spec.left}${spec.mergeBase ? "..." : ".."}${spec.right}`,
      baseRef: spec.left,
      headRef: spec.right,
      base,
      head,
    };
  }
  const head = await requireCommit(run, spec.rev);
  if (await isBranch(run, spec.rev)) {
    const baseRef = await defaultBranch(run);
    if (!baseRef) throw new RevisionReviewError(`There is no default branch to compare ${spec.rev} with. Use a range such as main...${spec.rev}.`);
    const baseCommit = await verifyCommit(run, baseRef);
    if (baseCommit === head) {
      throw new RevisionReviewError(`${spec.rev} is the default branch. Name a commit or a range to review, for example ${spec.rev}~3..${spec.rev}.`);
    }
    const base = await mergeBase(run, baseRef, head);
    return { label: `changes on ${spec.rev} since ${baseRef}`, baseRef, headRef: spec.rev, base, head };
  }
  const parent = await verifyCommit(run, `${head}^`);
  const subject = await subjectOf(run, head);
  return {
    label: `commit ${head.slice(0, 7)}${subject ? ` (${subject})` : ""}`,
    baseRef: parent ? parent.slice(0, 12) : "(empty tree)",
    headRef: spec.rev,
    base: parent ?? await emptyTree(run),
    head,
  };
}

/** Parses `git diff --numstat -z` into path → counts (renames keyed by the new path). */
function parseNumstat(stdout: string): Map<string, { added: number; removed: number; binary: boolean; oldPath?: string }> {
  const tokens = stdout.split("\0");
  const out = new Map<string, { added: number; removed: number; binary: boolean; oldPath?: string }>();
  for (let index = 0; index < tokens.length; index += 1) {
    const match = /^(-|\d+)\t(-|\d+)\t(.*)$/su.exec(tokens[index] ?? "");
    if (!match) continue;
    const binary = match[1] === "-" || match[2] === "-";
    let path = match[3]!;
    let oldPath: string | undefined;
    if (path === "") {
      oldPath = tokens[index + 1];
      path = tokens[index + 2] ?? "";
      index += 2;
    }
    if (!path) continue;
    out.set(path, {
      added: binary ? 0 : Number(match[1]),
      removed: binary ? 0 : Number(match[2]),
      binary,
      ...(oldPath && oldPath !== path ? { oldPath } : {}),
    });
  }
  return out;
}

/** Kind of every changed path from `git diff --name-status -z`. */
function parseNameStatus(stdout: string): Map<string, RevisionReviewFileKind> {
  const tokens = stdout.split("\0");
  const out = new Map<string, RevisionReviewFileKind>();
  for (let index = 0; index < tokens.length; index += 1) {
    const code = tokens[index] ?? "";
    if (!code) continue;
    const letter = code[0];
    if (letter === "R" || letter === "C") {
      const next = tokens[index + 2];
      if (next) out.set(next, letter === "R" ? "renamed" : "copied");
      index += 2;
      continue;
    }
    const path = tokens[index + 1];
    index += 1;
    if (!path) continue;
    out.set(path, letter === "A" ? "added" : letter === "D" ? "deleted" : letter === "T" ? "type-changed" : "modified");
  }
  return out;
}

/** Splits a full `git diff` into per-file patches keyed by the new path. */
export function splitDiffByFile(diff: string): Map<string, string> {
  const out = new Map<string, string>();
  const sections = diff.split(/^(?=diff --git )/mu).filter((section) => section.startsWith("diff --git "));
  for (const section of sections) {
    const plus = /^\+\+\+ (?:b\/)?(.+)$/mu.exec(section)?.[1];
    const renameTo = /^rename to (.+)$/mu.exec(section)?.[1];
    const header = /^diff --git a\/(.+) b\/(.+)$/mu.exec(section);
    const path = plus && plus !== "/dev/null" ? plus : (renameTo ?? header?.[2] ?? header?.[1]);
    if (path) out.set(path.replace(/\t$/u, ""), section.replace(/\n$/u, ""));
  }
  return out;
}

/** Resolves the target and reads its per-file patches, limited to the workspace folder. */
export async function readRevisionReviewDiff(
  provider: GitCommandProvider,
  request: RevisionReviewRequest,
): Promise<RevisionReviewDiff> {
  const cwd = request.workspacePath;
  const run: Run = (args, options) =>
    provider.run({ cwd, args, timeoutMs: TIMEOUT_MS, ...(options?.maxOutputBytes ? { maxOutputBytes: options.maxOutputBytes } : {}) });
  const top = await run(["rev-parse", "--show-toplevel"]);
  if (top.exitCode !== 0) throw new RevisionReviewError("This folder is not a Git repository.");
  // `--relative` limits every diff to the workspace folder and prints paths relative to it.
  const resolved = await resolveTarget(run, request.target);
  if (resolved.base === resolved.head) throw new RevisionReviewError(`Nothing to review: ${resolved.label} is empty.`);
  const range = [resolved.base, resolved.head];
  const [numstat, nameStatus] = await Promise.all([
    run(
      [
        "-c",
        "core.quotePath=false",
        ...REVIEW_DIFF_CONFIG,
        ...REVIEW_DIFF_FLAGS,
        "--numstat",
        "-z",
        "--relative",
        ...range,
      ],
      { maxOutputBytes: 8 * 1024 * 1024 },
    ),
    run(
      [
        "-c",
        "core.quotePath=false",
        ...REVIEW_DIFF_CONFIG,
        ...REVIEW_DIFF_FLAGS,
        "--name-status",
        "-z",
        "--relative",
        ...range,
      ],
      { maxOutputBytes: 8 * 1024 * 1024 },
    ),
  ]);
  if (numstat.outputTruncated || nameStatus.outputTruncated) throw new RevisionReviewError("Change metadata exceeds the response limit.");
  if (numstat.exitCode !== 0) throw new RevisionReviewError(`Git could not list the changes: ${failure(numstat)}`);
  if (nameStatus.exitCode !== 0) throw new RevisionReviewError(`Git could not list the changes: ${failure(nameStatus)}`);
  const stats = parseNumstat(numstat.stdout);
  if (stats.size === 0) throw new RevisionReviewError(`Nothing to review: ${resolved.label} changes no files here.`);
  const kinds = parseNameStatus(nameStatus.stdout);
  const diff = await run(
    [
      "-c",
      "core.quotePath=false",
      ...REVIEW_DIFF_CONFIG,
      ...REVIEW_DIFF_FLAGS,
      "-U3",
      "--relative",
      ...range,
    ],
    { maxOutputBytes: REVISION_REVIEW_MAX_DIFF_BYTES },
  );
  if (diff.exitCode !== 0 && !diff.outputTruncated) throw new RevisionReviewError(`Git could not read the diff: ${failure(diff)}`);
  const patches = splitDiffByFile(diff.stdout);
  // Git was stopped at the size limit: the last file's patch may be cut, so it is not reviewed.
  if (diff.outputTruncated) {
    const last = [...patches.keys()].at(-1);
    if (last !== undefined) patches.delete(last);
  }
  const files: RevisionReviewFile[] = [...stats.entries()].map(([path, stat]) => {
    const patch = stat.binary ? undefined : patches.get(path);
    return {
      path,
      ...(stat.oldPath ? { oldPath: stat.oldPath } : {}),
      kind: kinds.get(path) ?? (stat.oldPath ? "renamed" : "modified"),
      added: stat.added,
      removed: stat.removed,
      ...(stat.binary ? { binary: true } : {}),
      ...(patch ? { patch } : {}),
    };
  });
  return {
    label: resolved.label,
    baseRef: resolved.baseRef,
    headRef: resolved.headRef,
    baseCommit: resolved.base,
    headCommit: resolved.head,
    files,
    truncated: diff.outputTruncated,
  };
}
