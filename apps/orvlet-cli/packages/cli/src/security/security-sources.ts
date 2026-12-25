// What `orvlet security scan` reads (specs/security-gate.md, "Sources"): the staged blobs, the files
// of a commit range, the uncommitted working tree, or the whole tree, with the added line numbers of
// each changed file. Git runs hardened with argument arrays; refs are checked so they are never
// options. Files that may contain secrets are never read.
import { lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isSensitiveSecurityGatePath, parseSecurityScanAddedLines, type SecurityGateFile } from "@orvlet/core";
import { GIT_EMPTY_TREE, ReviewSourceError, checkRef, parseRange, runGitCommand, type RunGit } from "../review/git-diff.js";

export const SECURITY_SCAN_MAX_FILES = 5_000;
export const SECURITY_SCAN_MAX_FILE_BYTES = 1024 * 1024;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git", "dist", "build", "out", "coverage", ".next", ".turbo", ".cache", "vendor"]);
const DIFF_FLAGS = ["--unified=0", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/"] as const;

export type SecuritySource =
  | { kind: "staged" }
  | { kind: "uncommitted" }
  | { kind: "base"; ref: string }
  | { kind: "range"; from: string; to: string; symmetric: boolean }
  | { kind: "tree" };

export interface CollectedSecurityFiles {
  root: string;
  label: string;
  /** Whether the source is a set of changes (then a staged `.env` is itself a finding). */
  changes: boolean;
  files: SecurityGateFile[];
  skipped: Array<{ path: string; reason: string }>;
  truncated: boolean;
}

export function describeSecuritySource(source: SecuritySource): string {
  switch (source.kind) {
    case "staged":
      return "staged changes";
    case "uncommitted":
      return "uncommitted changes";
    case "base":
      return `changes on this branch since ${source.ref}`;
    case "range":
      return `changes ${source.from}${source.symmetric ? "..." : ".."}${source.to}`;
    case "tree":
      return "the working tree";
  }
}

export function parseSecuritySource(input: { staged?: boolean; uncommitted?: boolean; tree?: boolean; base?: string; range?: string }): SecuritySource {
  const chosen: SecuritySource[] = [];
  if (input.staged) chosen.push({ kind: "staged" });
  if (input.uncommitted) chosen.push({ kind: "uncommitted" });
  if (input.tree) chosen.push({ kind: "tree" });
  if (input.base !== undefined) chosen.push({ kind: "base", ref: checkRef(input.base) });
  if (input.range !== undefined) {
    const range = parseRange(input.range);
    if (!range || range.kind !== "range") throw new ReviewSourceError(`Not a range: ${input.range}. Use <from>..<to>.`);
    chosen.push(range);
  }
  if (chosen.length > 1) throw new ReviewSourceError("Choose one of --staged, --uncommitted, --tree, --base or --range.");
  return chosen[0] ?? { kind: "staged" };
}

async function git(runGit: RunGit, args: readonly string[], cwd: string): Promise<string> {
  const result = await runGit(args, cwd);
  if (result.code !== 0) throw new ReviewSourceError(`git ${args[0]} failed (exit code ${result.code}).`);
  return result.stdout;
}

function inSkippedFolder(path: string): boolean {
  return path.split("/").slice(0, -1).some((segment) => SKIPPED_FOLDERS.has(segment));
}

function textOrReason(bytes: Buffer): { content: string } | { reason: string } {
  if (bytes.byteLength > SECURITY_SCAN_MAX_FILE_BYTES) return { reason: "larger than 1 MiB" };
  if (bytes.subarray(0, 8192).includes(0)) return { reason: "binary" };
  return { content: bytes.toString("utf8") };
}

async function readWorkingFile(root: string, path: string): Promise<{ content: string } | { reason: string }> {
  const info = await lstat(join(root, path)).catch(() => undefined);
  if (!info) return { reason: "missing" };
  if (info.isSymbolicLink()) return { reason: "symbolic link" };
  if (!info.isFile()) return { reason: "not a file" };
  if (info.size > SECURITY_SCAN_MAX_FILE_BYTES) return { reason: "larger than 1 MiB" };
  return textOrReason(await readFile(join(root, path)));
}

/** A blob at `<rev>:<path>` (or `:<path>` for the index), read through `git cat-file`. */
async function readBlob(runGit: RunGit, root: string, spec: string): Promise<{ content: string } | { reason: string }> {
  const size = await runGit(["cat-file", "-s", spec], root);
  if (size.code !== 0) return { reason: "missing" };
  if (Number(size.stdout.trim()) > SECURITY_SCAN_MAX_FILE_BYTES) return { reason: "larger than 1 MiB" };
  const blob = await runGit(["cat-file", "blob", spec], root, { maxBuffer: SECURITY_SCAN_MAX_FILE_BYTES + 1024 });
  if (blob.code !== 0) return { reason: "unreadable" };
  return textOrReason(Buffer.from(blob.stdout, "utf8"));
}

export async function collectSecurityFiles(input: { cwd: string; source: SecuritySource; runGit?: RunGit }): Promise<CollectedSecurityFiles> {
  const runGit = input.runGit ?? runGitCommand;
  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], input.cwd);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") throw new ReviewSourceError(`Not a Git working tree: ${input.cwd}`);
  const root = (await git(runGit, ["rev-parse", "--show-toplevel"], input.cwd)).trim();
  const hasHead = (await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], root)).code === 0;
  const head = hasHead ? "HEAD" : GIT_EMPTY_TREE;
  const source = input.source;
  const skipped: CollectedSecurityFiles["skipped"] = [];
  const files: SecurityGateFile[] = [];
  let truncated = false;
  const add = async (path: string, lines: ReadonlySet<number> | undefined, read: () => Promise<{ content: string } | { reason: string }>) => {
    if (inSkippedFolder(path)) return;
    if (files.length >= SECURITY_SCAN_MAX_FILES) {
      truncated = true;
      return;
    }
    if (isSensitiveSecurityGatePath(path)) {
      files.push({ path });
      return;
    }
    const result = await read();
    if ("reason" in result) skipped.push({ path, reason: result.reason });
    else files.push({ path, content: result.content, ...(lines ? { lines } : {}) });
  };

  if (source.kind === "tree") {
    const tracked = (await git(runGit, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], root)).split("\0").filter(Boolean);
    for (const path of [...new Set(tracked)].sort()) await add(path, undefined, () => readWorkingFile(root, path));
    return { root, label: describeSecuritySource(source), changes: false, files, skipped, truncated };
  }

  const diffArgs =
    source.kind === "staged"
      ? ["diff", "--cached", ...DIFF_FLAGS, head]
      : source.kind === "uncommitted"
        ? ["diff", ...DIFF_FLAGS, head]
        : source.kind === "base"
          ? ["diff", ...DIFF_FLAGS, `${source.ref}...HEAD`]
          : ["diff", ...DIFF_FLAGS, `${source.from}${source.symmetric ? "..." : ".."}${source.to}`];
  const added = parseSecurityScanAddedLines(await git(runGit, diffArgs, root));
  const blobRevision = source.kind === "staged" ? "" : source.kind === "base" ? "HEAD" : source.kind === "range" ? source.to : undefined;
  for (const [path, lines] of [...added.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (lines.size === 0) continue;
    await add(path, lines, () => (blobRevision === undefined ? readWorkingFile(root, path) : readBlob(runGit, root, `${blobRevision}:${path}`)));
  }
  if (source.kind === "uncommitted") {
    const untracked = (await git(runGit, ["ls-files", "-z", "--others", "--exclude-standard"], root)).split("\0").filter(Boolean);
    for (const path of untracked.sort()) await add(path, undefined, () => readWorkingFile(root, path));
  }
  return { root, label: describeSecuritySource(source), changes: true, files, skipped, truncated };
}
