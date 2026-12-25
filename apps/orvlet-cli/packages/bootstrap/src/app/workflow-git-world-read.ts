// ============================================================
// git.* world reads: read-only **by construction**
// ============================================================
// This module is the **pure** half of git world-read: the fixed argv shape, and porcelain-v2 /
// log / parsing of the path-list output. Side effects (actually spawning a git) stay in workflow-world-read.ts.
//
// Why split into a pure module: here each item is a property that can be asserted on its own — "this op's argv is exactly these
// elements", "branch absence with a detached HEAD", "`-foo` rejected as base", "the file name is changed".
// On the executor side they can only be asserted indirectly through a fake port; here they can be asserted directly.
//
// ————————————————————————————————————————————————————————————————
// Yes, read-only — **the construction** is not validated, not checked
// ————————————————————————————————————————————————————————————————
// This module can only build argv for five permitted subcommands. No path can become a shell line — none of them.
// Script-provided strings are passed straight through as a subcommand or option: a strict character set (leading `-` forbidden, `..` sequence forbidden),
// path must be workspace-relative and non-escaping, and **always** after `--`, so that "not entering" is expressed by this code.
// The nature of things, rather than an authority check that one day may be forgotten.
//
// ————————————————————————————————————————————————————————————————
// Two output contracts across the whole module (all are tested and not printed from the document)
// ————————————————————————————————————————————————————————————————
// **1. `-z`: NUL Separate, the path is the same as the bits.** Not added `-z` when `core.quotePath` I think it is true, git sets
// non- ASCII path C reference to the eighth transition — `Documents.md`
// become a set `"\346\226\207..."`. The user in the warehouse
// It is normal and not a corner.`-z` Together to solve two things: the path is no longer referred to as a conversion, and**The name of the document**no longer
// Destroy line-by-line cutting (line-by-way cutting will divide it into
// two non-existing routes, and no error report — "rare and silent
// mistakes" it is
// This code does not accept the form of failure.) our own `git log` Also used `%x00` Separate the fields, so the whole race is consistent.
//
// **2. The path is always passed as "workspace-relative" and converted on our side once.** The test: `-z` will give
// `status --porcelain=v2` output**The warehouse is relative**The road, and nothing flag or config can change it back cwd relative to
// (`status.relativePaths` Yes porcelain -z not valid;`diff --name-only` It is also the stock root relative; and
// `ls-files --others` The assumption is **cwd relative to**. Three orders are three criteria.
//
// Here is a single rule:**The line is relatively stored**(`ls-files` Added `--full-name` to match,
// Use once again `rev-parse --show-prefix` Get workspace relative to the prefix of repository root and strip it off when parsing it
// "there is only one place, there is only one, and not three commands
// depend on each one different git the default value — this type of
// mixture is
// will give `changedFiles()` At the same time, two main routes are set bug (The workspace is the repository that happens to be the same at the time
// So it will not be found until a particular work area is a subcatalog).
//
// The only exception is `git.diff` of**The pattern text**: It’s not the track list we analyze, it’s a band `a/… b/…`
// The whole output of the head, cannot be removed in the aftermath git own `--relative` Let the standards match.

import { WorkflowError } from "@orvlet/dynamic-workflow";

/**
 * once git the world read an order to run. `argv` not included `"git"`
 * itself — the file name can be executed by the executing side,
 * This module does not touch the process at all.
 */
interface GitCommandPlan {
  readonly argv: readonly string[];
}

/** `git.status()` The return form. authority declaration is FACADE_DTS in `declare interface GitStatus`. */
export interface GitStatusResult {
  branch?: string;
  clean: boolean;
  staged: string[];
  unstaged: string[];
  untracked: string[];
}

/** `git.log()` The authority declares that it is FACADE_DTS in `declare interface GitCommit`. */
export interface GitCommitResult {
  hash: string;
  subject: string;
  author: string;
  date: string;
}

/**
 * base ref The stringent set of characters: the first character must be a letter/The numbers allow `[A-Za-z0-9._/@^~-]`.
 *
 * The first character is not allowed `-` The only one in this rule**Safety related**The part:`-foo` will be git When the option is not ref,
 * while"What options exist"It is not by us.The first character is not allowed `.`, Hands to stop `.` / `..` This is not legal ref,
 * It looks like the entrance area.
 *
 * Intently excluded: empty (one ref There is no legal reason for the emptiness,`{`/`}`(`@{u}` This type reflog The language, v1
 * not supported), `:` (`ref:path` language and any `..` (the area — v1
 * only accepted **the individual** ref). These are not "dangerous", just
 * beyond v1 promised words; accepting them is equal to
 * The script is based on a contract that no one wrote.
 */
const GIT_REF_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/@^~-]*$/;

/** `git log` The field format: NUL Separated hash / subject / author name / author date(ISO-8601). */
const GIT_LOG_PRETTY = "--pretty=format:%H%x00%s%x00%an%x00%aI";

/**
 * Workspace relative to repository root prefix`"sub/nested/"`, This is the relative route to the line of the warehouse root
 * The only basis for converting to workspace relative paths is the output of the top of this module 2.
 */
export const GIT_SHOW_PREFIX_ARGV: readonly string[] = ["rev-parse", "--show-prefix"];

/**
 * `git status` The fixed argv.`--branch` is GitStatus.branch the source;`-- .` Take the observation scope
 * Workspace (see {@link WORKSPACE_PATHSPEC}).
 */
export const GIT_STATUS_ARGV: readonly string[] = [
  "status",
  "--porcelain=v2",
  "-z",
  "--branch",
  "--",
  ".",
];

/**
 * Untracked files are fixed argv.`--exclude-standard` Let it respect .gitignore; `--full-name` Take it from
 * cwd Relative to the warehouses, with status / diff Export agreement (the output agreement at the top of this module) 2).
 */
const GIT_UNTRACKED_ARGV: readonly string[] = [
  "ls-files",
  "--others",
  "--exclude-standard",
  "-z",
  "--full-name",
  "--",
  ".",
];

/**
 * workspace pathspec. git.* is**The world read**, And this workflow"The World"Workspace:
 * files.glob/read/grep It’s a workspace range actor Session with workspace cwd, The authorization archive is also within the work area.
 * therefore git the observation is also in the same world — otherwise
 * `changedFiles()` will hand over the path outside the workspace, and
 * `changedFiles() → files.read(p)` This most obvious combination of two lines became a hole.
 *
 * The price ( v1 Intentionally accepted: Workspace is the repository subdirectories, and no changes to the subdirector are visible.
 */
const WORKSPACE_PATHSPEC = ".";

/**
 * Examination one base ref, Return to the original line. shape is not matched `DriverError`(node Class, Screenplay `catch`).
 * The wrong message is explained**Why**It was rejected, because the scripture side should be rewrite according to this, rather than guessing.
 */
function validateGitRef(op: string, value: string): string {
  if (value.length === 0) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op}: base must not be empty. Pass a ref such as "main" or omit it.`,
    );
  }
  if (value.startsWith("-")) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op}: base '${value}' starts with '-', which git would read as an option, ` +
        `not a ref. Pass a plain ref.`,
    );
  }
  if (value.includes("..")) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op}: base '${value}' is a '..' range; only a single ref is accepted. Pass ` +
        `one ref.`,
    );
  }
  if (!GIT_REF_PATTERN.test(value)) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op}: base '${value}' is not a valid ref. A ref starts with a letter or ` +
        `digit, followed by letters, digits and . _ / @ ^ ~ - (no whitespace or syntax ` +
        `characters such as {} :).`,
    );
  }
  return value;
}

/**
 * Verify a workspace relative path and return regularisation (separate as) `/`)The following series.
 *
 * Three articles, all**The termination of the law level**(No link link, see v1 No absolute path, no absolute path `-` The beginning,
 * Not allowed to include `..` Article 3 is the cross-border inspection of this side:`relative` The normalization results `..` It may only appear
 * Beginning, so"no `..` Not an absolute path"Equal to"Parsing is still in workspace".
 *
 * using `-` starting even in line `--` after that, it is safe, and it is
 * still rejected: it is deep defense — `--` when one day it is missing,
 * a `-foo` The path is an option.
 */
function validateGitPath(op: string, value: string): string {
  if (value.length === 0) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op}: path must not be empty. Pass a workspace-relative path or omit it.`,
    );
  }
  if (value.startsWith("-")) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op}: path '${value}' starts with '-', which git could read as an option. ` +
        `Pass a path that does not start with '-'.`,
    );
  }
  if (looksAbsolute(value)) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op}: path '${value}' is absolute; only workspace-relative paths are ` +
        `accepted. Pass the path relative to the workspace root.`,
    );
  }
  // The separator is united `/`: git of pathspec Eat on three platforms `/`, The model is written windows in style
  // The relative path is normal; normalization must be `..` check**beforehand**, otherwise `..\x` It will go out of the section.
  const normalized = value.replace(/\\/g, "/");
  if (normalized.split("/").includes("..")) {
    throw new WorkflowError(
      "DriverError",
      `world-read ${op}: path '${value}' contains a '..' segment and would leave the ` +
        `workspace. Pass a path inside the workspace.`,
    );
  }
  return normalized;
}

/**
 * The absolute path is determined**Not dependent on the current platform**: `node:path` of posix The edition is not recognized `C:\x`, This test is to be
 * Three platforms give the same answer (inter-platform principle: not accomplished according to the system behavior of the developer).
 */
function looksAbsolute(value: string): boolean {
  return value.startsWith("/") || value.startsWith("\\") || /^[A-Za-z]:[\\/]?/.test(value);
}

/**
 * `git.changedFiles(base?)` Command to run.
 *
 * none base The time is**Two items**Combination of Command:`diff --name-only HEAD` Added `ls-files --others
 * --exclude-standard`. Untracking files are a change for the reader, missing them will make this original word in a new one
 * feature There was no use in the branch (at that time almost all new files were not traced).
 *
 * given base Only one time:`diff --name-only <base>`. "Compared to some ref What changed"One about
 * **Followed history** the problem — one never entered git documents and
 * any ref no comparison.
 */
export function gitChangedFilesPlan(base: string | undefined): GitCommandPlan[] {
  const ref = base === undefined ? "HEAD" : validateGitRef("git-changed-files", base);
  const tracked: GitCommandPlan = {
    argv: ["diff", "--name-only", "-z", ref, "--", WORKSPACE_PATHSPEC],
  };
  if (base !== undefined) return [tracked];
  return [tracked, { argv: [...GIT_UNTRACKED_ARGV] }];
}

/**
 * `git.diff(base?, path?)` of argv. base The lack of `HEAD`; path default is workspace pathspec `.`,
 * and**Always**on line `--` After that, such a path that is exactly the same as the branch will not be git Interpreted by ref (It will not be in turn).
 *
 * `--relative` In this article it is necessary, the reason is different from elsewhere: in the amendment text `a/… b/…` The head is git Written by myself,
 * We don’t analyze, nor do we have the right to dismiss the prejudice, so we can only give it git by cwd (= Workspace) is the base output. Less it,
 * `changedFiles()` said "only a.md changed" while `diff()` give a belt
 * `../x` the storage level — two original languages
 * will be right"What is changing"Give different answers.
 *
 * `--relative` It will also be excluded cwd Changes outside, so `-- .` in no path Time is overwhelming.**It is intentional**:
 * The scope should not rely quietly on the other flag The side effects, written to be argv Testing to hold.
 */
export function gitDiffArgv(base: string | undefined, path: string | undefined): string[] {
  const ref = base === undefined ? "HEAD" : validateGitRef("git-diff", base);
  const pathspec = path === undefined ? WORKSPACE_PATHSPEC : validateGitPath("git-diff", path);
  return ["diff", "--relative", ref, "--", pathspec];
}

/**
 * `git.log(count)` of argv. count by the calling party and in [1, cap] within .
 *
 * **I didn’t mean to pathspec, with the rest of the nation op Uneven to the same.** commit the stock level; to the log Added one
 * pathspec It will change its meaning"The ones that touched the workspace commit", This is another question, no one has answered. log Reading is
 * History of the data ( hash / subject / author / date), Not the path in workspace, so workspace is not tied to it
 * objects that can be applied.
 */
export function gitLogArgv(count: number): string[] {
  return ["log", `-n${count}`, GIT_LOG_PRETTY];
}

/** `rev-parse --show-prefix` The output → The front line (when the warehouse is empty). */
export function parseGitShowPrefix(stdout: string): string {
  return stdout.replace(/\r?\n$/, "");
}

/**
 * the `-z` Exit to section: By NUL Cut, remove the empty area (the end of the NUL The terminator will leave a vacuum).
 *
 * The empty area is safe and right rename The double-part consumption of the item has no effect: the route is never empty, so the empty field can only come from
 * The end of itself.
 */
function nulSegments(stdout: string): string[] {
  return stdout.split("\u0000").filter((segment) => segment.length > 0);
}

/**
 * Strip workspace prefix and convert repository root relative path to**Workspace relative**Route (output agreement at the top of this module) 2).
 *
 * The way out of the front**A loud failure**Instead of handing it over as it is.`-- .` It’s guaranteed that every path is within the workspace, so
 * Going here indicates that some assumption is broken; at this time, put a band `../` The path to the script is exactly what this closure must prevent,
 * The script will take it `files.read`. It is better to let the nodes fail.
 */
function stripWorkspacePrefix(prefix: string, path: string): string {
  if (prefix.length === 0) return path;
  if (path.startsWith(prefix)) return path.slice(prefix.length);
  throw new WorkflowError(
    "DriverError",
    `git reported path '${path}' outside the workspace prefix '${prefix}'. The pathspec should ` +
      `have scoped the read to the workspace, so the scoping is broken; report this as a bug.`,
  );
}

/**
 * Analysis `git status --porcelain=v2 -z --branch -- .`.
 *
 * The first character is the type of record:`#` The main information,`1` The normal change,`2` The name/to copy,`u` not integrated,`?` not traced,
 * `!` It is ignored (only `--ignored` It is not here, it is not here.)`1`/`2` of `XY` The two are separate**The temporary area**and
 * **workspace** the state, `.` stated unchanged — a document can enter
 * simultaneously staged and unstaged (changed and suspended
 * and then change).
 *
 * two places `-z` Specific forms (all have been tested):
 *   - The first information is the same NUL Ending, not changing.
 *   - **rename/copy It includes two parts**: `2 … R100 <The New Road>\0<The original route>`(not carrying `-z` The two used TAB The separation).
 *     So the analysis must be clearly more consumed, otherwise the original
 *     route will be considered the next record — it does not begin with a
 *     type of character
 *     It will be lost in silence. the original path itself will not be delivered: facade The report is"What routes have changed now?".
 *
 * The route is recorded**The end**Not the length of the field: the path can contain space (even shift lines,`-z` It is kept, so to
 * "before jumping N Separate the field, take the rest of the text"Not all, not all split.
 */
export function parseGitStatusPorcelainV2(stdout: string, prefix = ""): GitStatusResult {
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  let branch: string | undefined;

  const segments = nulSegments(stdout);
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index]!;
    if (segment.startsWith("# branch.head ")) {
      const head = segment.slice("# branch.head ".length);
      // detached HEAD when git Writing volume "(detached)". at this time branch **The absence**, Not with this
      // occupying the line — give it out as a branch name, the script will
      // take it to do it diff.
      if (head !== "(detached)") branch = head;
      continue;
    }
    if (segment.startsWith("#")) continue;

    const kind = segment[0];
    if (kind === "1" || kind === "2") {
      const xy = segment.split(" ")[1] ?? "..";
      // `1` The path is the 8 from a field;`2` more one `<X><score>` The field, so from the 9 From one to the other**The original route**
      // The whole of the following section (`-z` The distinction below is NUL), It must be clearly jumped.
      const path = fieldTail(segment, kind === "1" ? 8 : 9);
      if (kind === "2") index += 1;
      if (path.length === 0) continue;
      const relative = stripWorkspacePrefix(prefix, path);
      if (xy[0] !== undefined && xy[0] !== ".") staged.push(relative);
      if (xy[1] !== undefined && xy[1] !== ".") unstaged.push(relative);
      continue;
    }
    if (kind === "u") {
      // Not merged (conflict): calculate workspace to be processed, drop
      // unstaged. It is true "waiting for", while staged will be misleading —
      // Not a conflict document"ready to submit".
      const path = fieldTail(segment, 10);
      if (path.length > 0) unstaged.push(stripWorkspacePrefix(prefix, path));
      continue;
    }
    if (kind === "?") {
      const path = fieldTail(segment, 1);
      if (path.length > 0) untracked.push(stripWorkspacePrefix(prefix, path));
    }
    // `!` With unidentified section: jumping.
  }

  const clean = staged.length === 0 && unstaged.length === 0 && untracked.length === 0;
  return {
    ...(branch === undefined ? {} : { branch }),
    clean,
    staged: sortedUnique(staged),
    unstaged: sortedUnique(unstaged),
    untracked: sortedUnique(untracked),
  };
}

/**
 * Analysis {@link GIT_LOG_PRETTY} Output: Each line has a record, fields with NUL The Separation.
 *
 * This article is**Change the way**The records are reliable, unlike in the case of the path list:`%s` is commit message The first line,
 * There is no change in line, and the remaining three fields ( hash / author name / ISO It does not include any shift, so here
 * No need `-z`.
 *
 * The number of fields is not equal 4 The formatting string and the detector are all in this module, the two disconnected can only be locally changed from the shell,
 * One fills only half commit It will flow in the way journal With the model up.
 */
export function parseGitLog(stdout: string): GitCommitResult[] {
  const commits: GitCommitResult[] = [];
  for (const raw of stdout.split("\n")) {
    const record = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (record.length === 0) continue;
    const fields = record.split("\u0000");
    if (fields.length !== 4) {
      throw new WorkflowError(
        "DriverError",
        `world-read git-log: cannot parse the output; a record should have 4 NUL-separated ` +
          `fields, got ${fields.length}. Retry, and report this as a bug if it persists.`,
      );
    }
    commits.push({
      hash: fields[0]!,
      subject: fields[1]!,
      author: fields[2]!,
      date: fields[3]!,
    });
  }
  return commits;
}

/**
 * the `--name-only -z` / `ls-files -z` The output is cut**Workspace relative**The route list.
 * Both have been made argv Relative to the stock (`--full-name`), Therefore, there is one unification of the front line.
 */
export function parseGitPathList(stdout: string, prefix = ""): string[] {
  return nulSegments(stdout).map((path) => stripWorkspacePrefix(prefix, path));
}

/**
 * from the `index` A space separated from the field**The entire rest of text**. porcelain v2 The fields are single spaces separated and long,
 * Only the path is in the end and can contain space, so"skip N A space to get the rest of the text"This is the only right way here.
 */
function fieldTail(line: string, index: number): string {
  let at = 0;
  for (let i = 0; i < index; i += 1) {
    const next = line.indexOf(" ", at);
    if (next === -1) return "";
    at = next + 1;
  }
  return line.slice(at);
}

/** Weight and order. journal This is the value, so it must depend only on the content and not on it git The output order. */
function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}
