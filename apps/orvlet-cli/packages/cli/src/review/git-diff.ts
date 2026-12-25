// What `orvlet review` reviews (specs/headless-cli.md): the Git diff of one source, split into
// per-file patches within the Review pane's limits (specs/change-review.md). Git runs with an
// argument array (no shell), and every ref is checked so it can never be read as an option.
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import { lstat, readFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import {
  CHANGE_REVIEW_MAX_FILE_PATCH_CHARS,
  CHANGE_REVIEW_MAX_FILES,
  CHANGE_REVIEW_MAX_TOTAL_PATCH_CHARS,
  type ChangeReviewFile,
} from "@orvlet/shared/change-review";

/** Git's empty tree: what a repository without commits is compared with. */
export const GIT_EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
export const UNTRACKED_FILE_MAX_BYTES = 256 * 1024;
const GIT_MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const GIT_TIMEOUT_MS = 60_000;
const REF_PATTERN = /^[A-Za-z0-9._/~^@{}:+-]{1,200}$/u;
const DIFF_FLAGS = [
  "--no-color",
  "--no-ext-diff",
  "--no-textconv",
  "--find-renames",
  // `diff.noprefix` or `diff.mnemonicPrefix` in the user's Git config would change the path prefixes.
  "--src-prefix=a/",
  "--dst-prefix=b/",
] as const;

export type ReviewSource =
  | { kind: "uncommitted" }
  | { kind: "staged" }
  | { kind: "base"; ref: string }
  | { kind: "commit"; ref: string }
  | { kind: "range"; from: string; to: string; symmetric: boolean };

export interface ReviewDiff {
  label: string;
  /** Repository top level: the reviewer's workspace. */
  root: string;
  files: ChangeReviewFile[];
  skipped: Array<{ path: string; reason: string }>;
}

export class ReviewSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReviewSourceError";
  }
}

export type RunGit = (
  args: readonly string[],
  cwd: string,
  options?: { signal?: AbortSignal; maxBuffer?: number; timeout?: number; indexFile?: string },
) => Promise<{ code: number; stdout: string }>;

/** `/review` and `/diff` Git, hardened at `read` (specs/git-hardening.md). */
export const runGitCommand: RunGit = async (args, cwd, options) => {
  try {
    const result = await runHardenedGit(cwd, ["-c", "core.quotePath=false", ...args], {
      trust: "read",
      ...(options?.indexFile ? { env: { GIT_INDEX_FILE: options.indexFile } } : {}),
      maxOutputBytes: options?.maxBuffer ?? GIT_MAX_OUTPUT_BYTES,
      timeoutMs: options?.timeout ?? GIT_TIMEOUT_MS,
      ...(options?.signal ? { signal: options.signal } : {}),
    });
    const code = result.exitCode === 0 && !result.abnormal ? 0 : typeof result.exitCode === "number" && result.exitCode > 0 ? result.exitCode : 1;
    return { code, stdout: result.stdout };
  } catch {
    return { code: 1, stdout: "" };
  }
};

// Git may commit a temporary index (e.g. `commit -a`). Hardened Git deliberately drops
// inherited Git variables. Bind only the current worktree's regular index or Git-created lock.
export async function stagedReviewGit(
  cwd: string,
  runGit: RunGit,
  index = process.env.GIT_INDEX_FILE,
): Promise<RunGit> {
  if (!index) return runGit;
  const indexFile = resolve(cwd, index);
  const dir = await runGit(["rev-parse", "--absolute-git-dir"], cwd);
  if (
    dir.code !== 0 || dirname(indexFile) !== dir.stdout.trimEnd() ||
    !/^(?:index(?:\.lock)?|next-index-\d+\.lock)$/u.test(basename(indexFile)) ||
    !(await lstat(indexFile).catch(() => undefined))?.isFile()
  ) throw new ReviewSourceError("Cannot verify the Git index for this worktree.");
  return (args, root, options) => runGit(args, root, { ...options, indexFile });
}

export function checkRef(ref: string): string {
  if (!REF_PATTERN.test(ref) || ref.startsWith("-")) {
    throw new ReviewSourceError(`Not a usable Git ref: ${JSON.stringify(ref.slice(0, 80))}.`);
  }
  return ref;
}

/** `<from>..<to>` or `<from>...<to>`; anything else is not a range. */
export function parseRange(value: string): ReviewSource | undefined {
  const symmetric = value.includes("...");
  const parts = value.split(symmetric ? "..." : "..");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined;
  return { kind: "range", from: checkRef(parts[0]), to: checkRef(parts[1]), symmetric };
}

export function describeReviewSource(source: ReviewSource): string {
  switch (source.kind) {
    case "uncommitted":
      return "uncommitted changes";
    case "staged":
      return "staged changes";
    case "base":
      return `changes on this branch since ${source.ref}`;
    case "commit":
      return `commit ${source.ref}`;
    case "range":
      return `changes ${source.from}${source.symmetric ? "..." : ".."}${source.to}`;
  }
}

async function git(runGit: RunGit, args: readonly string[], cwd: string): Promise<string> {
  const result = await runGit(args, cwd);
  if (result.code !== 0)
    throw new ReviewSourceError(`git ${args[0]} failed (exit code ${result.code}).`);
  return result.stdout;
}

function diffArgs(source: ReviewSource, head: string): string[] {
  switch (source.kind) {
    case "uncommitted":
      return ["diff", ...DIFF_FLAGS, head];
    case "staged":
      return ["diff", "--cached", ...DIFF_FLAGS, head];
    case "base":
      return ["diff", ...DIFF_FLAGS, `${source.ref}...HEAD`];
    case "commit":
      return ["diff-tree", "-p", "-r", "--root", "--no-commit-id", ...DIFF_FLAGS, source.ref];
    case "range":
      return [
        "diff",
        ...DIFF_FLAGS,
        `${source.from}${source.symmetric ? "..." : ".."}${source.to}`,
      ];
  }
}

interface FilePatch {
  path: string;
  patch: string;
  reason?: string;
}

/** Splits `git diff` output at each `diff --git` header. */
export function splitGitDiff(output: string): FilePatch[] {
  const patches: FilePatch[] = [];
  const chunks = output
    .split(/^(?=diff --git )/mu)
    .filter((chunk) => chunk.startsWith("diff --git "));
  for (const chunk of chunks) {
    const lines = chunk.split("\n");
    const header = lines[0] ?? "";
    const plus = lines.find((line) => line.startsWith("+++ "));
    const renameTo = lines.find((line) => line.startsWith("rename to "));
    const headerPath = header.includes(" b/")
      ? header.slice(header.lastIndexOf(" b/") + 3)
      : header;
    const path =
      plus && plus !== "+++ /dev/null"
        ? plus.slice(4).replace(/^b\//u, "")
        : renameTo
          ? renameTo.slice("rename to ".length)
          : headerPath;
    const patch = chunk.replace(/\n$/u, "");
    if (plus === "+++ /dev/null" || lines.some((line) => line.startsWith("deleted file mode"))) {
      patches.push({ path, patch, reason: "deleted" });
    } else if (
      lines.some((line) => line.startsWith("Binary files ") || line === "GIT binary patch")
    ) {
      patches.push({ path, patch, reason: "binary" });
    } else if (!lines.some((line) => line.startsWith("@@"))) {
      patches.push({ path, patch, reason: "no diff" });
    } else {
      patches.push({ path, patch });
    }
  }
  return patches;
}

/** A patch for an untracked file, from its contents. */
export function addedFilePatch(path: string, contents: string): string {
  const lines = contents.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return [
    `diff --git a/${path} b/${path}`,
    "new file mode 100644",
    "--- /dev/null",
    `+++ b/${path}`,
    `@@ -0,0 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`),
  ].join("\n");
}

async function untrackedPatches(runGit: RunGit, root: string): Promise<FilePatch[]> {
  const listed = await git(runGit, ["ls-files", "--others", "--exclude-standard", "-z"], root);
  const patches: FilePatch[] = [];
  for (const path of listed.split("\0").filter(Boolean)) {
    const info = await lstat(join(root, path)).catch(() => undefined);
    if (!info || !info.isFile()) {
      patches.push({
        path,
        patch: "",
        reason: info?.isSymbolicLink() ? "symbolic link" : "no diff",
      });
      continue;
    }
    if (info.size > UNTRACKED_FILE_MAX_BYTES) {
      patches.push({ path, patch: "", reason: "too large" });
      continue;
    }
    const contents = await readFile(join(root, path));
    if (contents.includes(0)) {
      patches.push({ path, patch: "", reason: "binary" });
      continue;
    }
    if (contents.byteLength === 0) {
      patches.push({ path, patch: "", reason: "no diff" });
      continue;
    }
    patches.push({ path, patch: addedFilePatch(path, contents.toString("utf8")) });
  }
  return patches;
}

/** Applies the Review pane's limits in order; what does not fit is listed, never dropped silently. */
export function limitReviewPatches(
  patches: readonly FilePatch[],
): Pick<ReviewDiff, "files" | "skipped"> {
  const files: ChangeReviewFile[] = [];
  const skipped: ReviewDiff["skipped"] = [];
  let total = 0;
  for (const entry of patches) {
    if (entry.reason) {
      skipped.push({ path: entry.path, reason: entry.reason });
      continue;
    }
    if (files.length >= CHANGE_REVIEW_MAX_FILES) {
      skipped.push({ path: entry.path, reason: "file limit" });
      continue;
    }
    const clipped =
      entry.patch.length > CHANGE_REVIEW_MAX_FILE_PATCH_CHARS
        ? `${entry.patch.slice(0, CHANGE_REVIEW_MAX_FILE_PATCH_CHARS)}\n[… the rest of this file's diff was cut]`
        : entry.patch;
    if (total + clipped.length > CHANGE_REVIEW_MAX_TOTAL_PATCH_CHARS) {
      skipped.push({ path: entry.path, reason: "size limit" });
      continue;
    }
    total += clipped.length;
    files.push({ path: entry.path, patch: clipped });
  }
  return { files, skipped };
}

export async function collectReviewDiff(input: {
  cwd: string;
  source: ReviewSource;
  runGit?: RunGit;
  /** A commit gate may never pass a clipped or partial review. */
  requireComplete?: boolean;
}): Promise<ReviewDiff> {
  const runGit = input.runGit ?? runGitCommand;
  const inside = await runGit(["rev-parse", "--is-inside-work-tree"], input.cwd);
  if (inside.code !== 0 || inside.stdout.trim() !== "true") {
    throw new ReviewSourceError(input.requireComplete ? "Run local review in a Git worktree." : `Not a Git working tree: ${input.cwd}`);
  }
  const topLevel = await git(runGit, ["rev-parse", "--show-toplevel"], input.cwd);
  const root = topLevel.trim();
  if (input.requireComplete && (!root || topLevel.replace(/\n$/u, "") !== root || root.includes("\n"))) {
    throw new ReviewSourceError("Git did not report an unambiguous worktree.");
  }
  const hasHead = (await runGit(["rev-parse", "--verify", "--quiet", "HEAD"], root)).code === 0;
  const head = hasHead ? "HEAD" : GIT_EMPTY_TREE;
  if (
    !hasHead &&
    (input.source.kind === "base" ||
      input.source.kind === "commit" ||
      input.source.kind === "range")
  ) {
    throw new ReviewSourceError(
      "This repository has no commits yet; review the uncommitted changes instead.",
    );
  }
  const args = diffArgs(input.source, head);
  if (input.requireComplete) args.push("--");
  const output = await git(runGit, args, root);
  if (input.requireComplete && output && (!output.startsWith("diff --git ") || output.length > CHANGE_REVIEW_MAX_TOTAL_PATCH_CHARS)) {
    throw new ReviewSourceError("Git did not return a complete diff within the local review limits.");
  }
  const patches = splitGitDiff(output);
  // Git appends a tab separator to an unquoted +++ path containing a space.
  if (input.requireComplete) {
    for (const entry of patches) entry.path = entry.path.replace(/\t$/u, "");
  }
  if (input.requireComplete && (
    patches.length > CHANGE_REVIEW_MAX_FILES ||
    patches.some((entry) => entry.reason || entry.patch.length > CHANGE_REVIEW_MAX_FILE_PATCH_CHARS)
  )) throw new ReviewSourceError("Local review requires complete text patches within the review limits.");
  if (input.source.kind === "uncommitted") patches.push(...(await untrackedPatches(runGit, root)));
  return { label: describeReviewSource(input.source), root, ...limitReviewPatches(patches) };
}
