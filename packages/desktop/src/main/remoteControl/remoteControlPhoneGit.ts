/**
 * Phone workspace, git and review part (row 3218, specs/remote-control.md, "Opt-in phone pages"): status,
 * branches, commit and switch with a confirm step, review diffs with word-level highlights and the inline
 * review comments kept on the Mac. Electron-free; every command goes through an injectable runner.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { promisify } from "node:util";
import { mayHoldSecrets, PathRefused, resolveInside } from "./remoteControlPhoneFiles.js";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type GitRunner = (cwd: string, args: string[]) => Promise<GitResult>;

export const defaultGitRunner: GitRunner = async (cwd, args) => {
  try {
    const { stdout, stderr } = await promisify(execFile)("git", args, {
      cwd,
      timeout: 20_000,
      maxBuffer: 8 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" },
    });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const failure = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
    return { code: typeof failure.code === "number" ? failure.code : 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? failure.message ?? "git failed" };
  }
};

export interface StatusEntry {
  path: string;
  /** Two-letter porcelain code, for example " M", "A " or "??". */
  code: string;
}

/** `git status --porcelain=v1 -z` output into entries; renames report the new path. */
export function parseStatus(raw: string): StatusEntry[] {
  const parts = raw.split("\0");
  const entries: StatusEntry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.length < 4) continue;
    const code = part.slice(0, 2);
    entries.push({ path: part.slice(3), code });
    if (code[0] === "R" || code[0] === "C") i++; // the old path follows
  }
  return entries;
}

// ── Word-level diff ──

export type WordPiece = { t: "same" | "del" | "add"; s: string };

const TOKEN = /\s+|[A-Za-z0-9_]+|[^\sA-Za-z0-9_]/gu;
const MAX_TOKENS = 400;

/** Word-level difference of two lines: the changed words are marked, the rest is shared. */
export function wordDiff(before: string, after: string): { before: WordPiece[]; after: WordPiece[] } {
  const a = before.match(TOKEN) ?? [];
  const b = after.match(TOKEN) ?? [];
  if (a.length > MAX_TOKENS || b.length > MAX_TOKENS) return { before: [{ t: "del", s: before }], after: [{ t: "add", s: after }] };
  const table: number[][] = Array.from({ length: a.length + 1 }, () => Array.from({ length: b.length + 1 }, () => 0));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  const left: WordPiece[] = [];
  const right: WordPiece[] = [];
  const push = (list: WordPiece[], t: WordPiece["t"], s: string) => {
    const last = list[list.length - 1];
    if (last && last.t === t) last.s += s;
    else list.push({ t, s });
  };
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push(left, "same", a[i]!);
      push(right, "same", b[j]!);
      i++;
      j++;
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) push(left, "del", a[i++]!);
    else push(right, "add", b[j++]!);
  }
  while (i < a.length) push(left, "del", a[i++]!);
  while (j < b.length) push(right, "add", b[j++]!);
  return { before: left, after: right };
}

export interface DiffLine {
  type: "context" | "del" | "add";
  /** Line number in the old file (del, context) or the new file (add, context). */
  oldLine?: number;
  newLine?: number;
  text: string;
  /** Word-level pieces for a changed line that has a counterpart. */
  words?: WordPiece[];
}
export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

/** Parses one file's unified diff and adds word-level pieces to paired deleted/added lines. */
export function parseUnifiedDiff(diff: string): DiffHunk[] {
  const hunks: DiffHunk[] = [];
  let current: DiffHunk | null = null;
  let oldLine = 0;
  let newLine = 0;
  for (const line of diff.split("\n")) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
    if (header) {
      current = { header: line.slice(0, 200), lines: [] };
      hunks.push(current);
      oldLine = Number(header[1]);
      newLine = Number(header[2]);
      continue;
    }
    if (!current) continue;
    if (line.startsWith("+")) current.lines.push({ type: "add", newLine: newLine++, text: line.slice(1) });
    else if (line.startsWith("-")) current.lines.push({ type: "del", oldLine: oldLine++, text: line.slice(1) });
    else if (line.startsWith(" ")) current.lines.push({ type: "context", oldLine: oldLine++, newLine: newLine++, text: line.slice(1) });
  }
  for (const hunk of hunks) {
    // Pair each run of deleted lines with the added lines that follow it, one to one.
    let index = 0;
    while (index < hunk.lines.length) {
      if (hunk.lines[index]!.type !== "del") {
        index++;
        continue;
      }
      const dels: number[] = [];
      while (hunk.lines[index]?.type === "del") dels.push(index++);
      const adds: number[] = [];
      while (hunk.lines[index]?.type === "add") adds.push(index++);
      for (let k = 0; k < Math.min(dels.length, adds.length); k++) {
        const pair = wordDiff(hunk.lines[dels[k]!]!.text, hunk.lines[adds[k]!]!.text);
        hunk.lines[dels[k]!]!.words = pair.before;
        hunk.lines[adds[k]!]!.words = pair.after;
      }
    }
  }
  return hunks;
}

// ── Review comments, kept on the Mac ──

export interface ReviewComment {
  id: string;
  projectId: string;
  path: string;
  line: number;
  side: "old" | "new";
  text: string;
  at: number;
  device: string;
}

const COMMENTS_MAX = 500;
const COMMENT_MAX_CHARS = 2000;

export function createReviewComments(filePath: string, now: () => number) {
  let queue: Promise<unknown> = Promise.resolve();
  const read = async (): Promise<ReviewComment[]> => {
    try {
      const parsed: unknown = JSON.parse(await readFile(filePath, "utf8"));
      return Array.isArray(parsed) ? (parsed as ReviewComment[]) : [];
    } catch {
      return [];
    }
  };
  const write = async (comments: ReviewComment[]) => {
    await mkdir(dirname(filePath), { recursive: true });
    const temporary = `${filePath}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(comments), { mode: 0o600 });
    await rename(temporary, filePath);
  };
  const serial = <T>(run: () => Promise<T>): Promise<T> => {
    const next = queue.then(run, run);
    queue = next.catch(() => undefined);
    return next;
  };
  return {
    list: (projectId: string, path?: string) => read().then((all) => all.filter((comment) => comment.projectId === projectId && (path === undefined || comment.path === path))),
    add: (input: { projectId: string; path: string; line: number; side: "old" | "new"; text: string; device: string }) =>
      serial(async () => {
        const all = await read();
        const comment: ReviewComment = { id: randomUUID(), projectId: input.projectId, path: input.path, line: input.line, side: input.side, text: input.text.slice(0, COMMENT_MAX_CHARS), at: now(), device: input.device.slice(0, 64) };
        await write([...all, comment].slice(-COMMENTS_MAX));
        return comment;
      }),
    remove: (projectId: string, id: string) =>
      serial(async () => {
        const all = await read();
        const next = all.filter((comment) => !(comment.id === id && comment.projectId === projectId));
        if (next.length === all.length) return false;
        await write(next);
        return true;
      }),
  };
}

// ── Git operations ──

export const BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._\-/]{0,199}$/u;

export function createPhoneGit(run: GitRunner) {
  return {
    async status(cwd: string) {
      const branch = await run(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
      if (branch.code !== 0) return { ok: false as const, message: "This project is not a git repository." };
      const status = await run(cwd, ["status", "--porcelain=v1", "-z", "--untracked-files=normal"]);
      return { ok: true as const, branch: branch.stdout.trim(), entries: parseStatus(status.stdout).slice(0, 500) };
    },
    async branches(cwd: string) {
      const listed = await run(cwd, ["for-each-ref", "--format=%(refname:short)%09%(HEAD)", "refs/heads"]);
      if (listed.code !== 0) return { ok: false as const, message: "Branches could not be read." };
      const branches = listed.stdout.split("\n").filter(Boolean).map((line) => {
        const [name, head] = line.split("\t");
        return { name: name ?? "", current: head === "*" };
      });
      return { ok: true as const, branches: branches.slice(0, 200) };
    },
    /** Stages exactly the ticked files and commits them with the message the user typed. */
    async commit(cwd: string, paths: readonly string[], message: string) {
      const text = message.trim();
      if (!text || text.length > 2000) return { ok: false as const, message: "Type a commit message (up to 2000 characters)." };
      if (paths.length === 0 || paths.length > 200) return { ok: false as const, message: "Tick the files to commit." };
      const checked: string[] = [];
      for (const path of paths) {
        try {
          checked.push((await resolveInside(cwd, path).catch(async (error) => {
            // A deleted file is not on disk; its path is still valid when it stays inside the project.
            if (error instanceof PathRefused && !path.includes("..") && !path.startsWith("/") && !path.startsWith(".git")) return { relative: path.replace(/^\.\//u, "") };
            throw error;
          })).relative);
        } catch {
          return { ok: false as const, message: "One of those files is not inside the project." };
        }
      }
      const added = await run(cwd, ["add", "-A", "--", ...checked]);
      if (added.code !== 0) return { ok: false as const, message: added.stderr.trim().slice(0, 500) || "git add failed." };
      const done = await run(cwd, ["commit", "-m", text, "--", ...checked]);
      if (done.code !== 0) return { ok: false as const, message: (done.stderr || done.stdout).trim().slice(0, 500) || "git commit failed." };
      const head = await run(cwd, ["rev-parse", "--short", "HEAD"]);
      return { ok: true as const, commit: head.stdout.trim() };
    },
    async switchBranch(cwd: string, branch: string) {
      if (!BRANCH_NAME.test(branch)) return { ok: false as const, message: "That branch name is not valid." };
      const known = await this.branches(cwd);
      if (!known.ok || !known.branches.some((entry) => entry.name === branch)) return { ok: false as const, message: "That branch does not exist." };
      const done = await run(cwd, ["switch", branch]);
      if (done.code !== 0) return { ok: false as const, message: (done.stderr || done.stdout).trim().slice(0, 500) || "git switch failed." };
      return { ok: true as const, branch };
    },
    /** Per-file diffs of the working tree against HEAD (untracked files are shown as new files). */
    async review(cwd: string, onlyPath?: string) {
      const status = await this.status(cwd);
      if (!status.ok) return status;
      const files: Array<{ path: string; code: string; hunks: DiffHunk[]; binary: boolean; secret?: true }> = [];
      for (const entry of status.entries.slice(0, 100)) {
        if (onlyPath !== undefined && entry.path !== onlyPath) continue;
        // A file that may hold secrets is listed by name only: its diff would carry the secret to the phone.
        if (mayHoldSecrets(entry.path)) {
          files.push({ path: entry.path, code: entry.code, hunks: [], binary: false, secret: true });
          continue;
        }
        const untracked = entry.code === "??";
        const diff = untracked
          ? await run(cwd, ["diff", "--no-color", "--no-index", "-U3", "--", "/dev/null", entry.path])
          : await run(cwd, ["diff", "--no-color", "-U3", "HEAD", "--", entry.path]);
        // `git diff --no-index` exits 1 when the files differ; that is not a failure.
        const text = diff.stdout;
        files.push({ path: entry.path, code: entry.code, hunks: parseUnifiedDiff(text).slice(0, 200), binary: /^Binary files /mu.test(text) });
      }
      return { ok: true as const, branch: status.branch, files };
    },
  };
}
export type PhoneGit = ReturnType<typeof createPhoneGit>;
