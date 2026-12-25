// Automatic changed-file discovery around a foreground Bash command (specs/shell-command-diffs.md,
// "Automatic changed-file discovery"). The names come from metadata only: Git status through the
// read-only Git route and file-system stat. The bounded content diffs of the listed paths
// ("Automatic content diffs") are in bash-change-diffs.ts.
import { resolve } from "node:path";
import type { BashInput, BashOutput } from "@orvlet/contracts";
import { runReadOnlyGit } from "../git-read.js";
import type { ToolExecutionContext } from "../types.js";
import {
  boundedPatch,
  readCommittedForDiff,
  readDiskForDiff,
  SHELL_CHANGE_DIFF_MAX_BEFORE_BYTES,
  SHELL_CHANGE_DIFF_MAX_BEFORE_FILES,
  SHELL_CHANGE_DIFF_MAX_FILES,
  SHELL_CHANGE_DIFF_MAX_TOTAL_CHARS,
  type ContentRead,
} from "./bash-change-diffs.js";

type ShellChangeDiscovery = NonNullable<NonNullable<BashOutput["fileObservations"]>["discovered"]>;
const SHELL_CHANGE_DISCOVERY_MAX_FILES = 200;
export const SHELL_CHANGE_DISCOVERY_MAX_ENTRIES = 2_000;
type ChangeKind = ShellChangeDiscovery["files"][number]["change"];

export interface StatusEntry {
  code: string;
  size?: number;
  mtimeMs?: number;
  fileId?: string;
}

export type DiscoverySnapshot =
  | { ok: true; root: string; entries: Map<string, StatusEntry>; head?: string }
  | { ok: false; reason: string };

/** Parses `git status --porcelain=v1 -z --no-renames` output into path → two-letter status code. */
export function parsePorcelainZ(stdout: string): Map<string, string> | null {
  const entries = new Map<string, string>();
  for (const record of stdout.split("\0")) {
    if (!record) continue;
    if (record.length < 4 || record[2] !== " ") return null;
    entries.set(record.slice(3), record.slice(0, 2));
  }
  return entries;
}

const isDeleted = (code: string) => code.includes("D");
const isAdded = (code: string) => code === "??" || code.includes("A");

/** Compares two snapshots. Pure; exported for tests. */
export function compareDiscoverySnapshots(
  before: Map<string, StatusEntry>,
  after: Map<string, StatusEntry>,
): Array<{ path: string; change: ChangeKind }> {
  const changes: Array<{ path: string; change: ChangeKind }> = [];
  const paths = [...new Set([...before.keys(), ...after.keys()])].sort();
  for (const path of paths) {
    const old = before.get(path);
    const now = after.get(path);
    if (!old && now) {
      changes.push({ path, change: isDeleted(now.code) ? "deleted" : isAdded(now.code) ? "added" : "modified" });
      continue;
    }
    if (old && !now) {
      // Dirty before, clean or absent after: an untracked file that disappeared was deleted.
      changes.push({ path, change: old.code === "??" ? "deleted" : "reverted" });
      continue;
    }
    if (!old || !now) continue;
    if (isDeleted(now.code) && !isDeleted(old.code)) {
      changes.push({ path, change: "deleted" });
    } else if (old.fileId && now.fileId && old.fileId !== now.fileId && now.size !== undefined) {
      changes.push({ path, change: "replaced" });
    } else if (old.code !== now.code || old.size !== now.size || old.mtimeMs !== now.mtimeMs) {
      changes.push({ path, change: isDeleted(old.code) && !isDeleted(now.code) ? "added" : "modified" });
    }
  }
  return changes;
}

async function takeSnapshot(context: ToolExecutionContext): Promise<DiscoverySnapshot> {
  const top = await runReadOnlyGit(context, ["rev-parse", "--show-toplevel"], { toolName: "Bash", maxBytes: 64 * 1024 });
  if (!top.ok) return { ok: false, reason: "The workspace is not a Git work tree, so changed files cannot be listed." };
  const root = top.stdout.trim();
  const status = await runReadOnlyGit(
    context,
    ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=all"],
    { toolName: "Bash", maxBytes: 4 * 1024 * 1024 },
  );
  if (!status.ok) return { ok: false, reason: "Git status failed, so changed files cannot be listed." };
  const codes = parsePorcelainZ(status.stdout);
  if (!codes) return { ok: false, reason: "Git status output could not be read." };
  if (codes.size > SHELL_CHANGE_DISCOVERY_MAX_ENTRIES) {
    return { ok: false, reason: `More than ${SHELL_CHANGE_DISCOVERY_MAX_ENTRIES} paths are changed or untracked; changes are not listed.` };
  }
  const entries = new Map<string, StatusEntry>();
  const fs = context.fileSystemPort;
  for (const [path, code] of codes) {
    const entry: StatusEntry = { code };
    if (fs) {
      try {
        const facts = await fs.stat({ path: resolve(root, path) });
        if (facts.kind === "file" || facts.kind === "symlink") {
          entry.size = facts.sizeBytes;
          entry.mtimeMs = facts.mtimeMs;
          if (facts.fileId) entry.fileId = facts.fileId;
        }
      } catch {
        // A path Git lists that is gone (deleted) has no metadata.
      }
    }
    entries.set(path, entry);
  }
  return { ok: true, root, entries };
}

/** The before contents of paths already dirty before the command, within the before-read bounds. */
async function readDirtyBefore(context: ToolExecutionContext, snapshot: Extract<DiscoverySnapshot, { ok: true }>): Promise<Map<string, ContentRead>> {
  const contents = new Map<string, ContentRead>();
  let bytes = 0;
  for (const [path, entry] of snapshot.entries) {
    if (isDeleted(entry.code)) continue;
    if (contents.size >= SHELL_CHANGE_DIFF_MAX_BEFORE_FILES || bytes + (entry.size ?? 0) > SHELL_CHANGE_DIFF_MAX_BEFORE_BYTES) break;
    const read = await readDiskForDiff(context, snapshot.root, path);
    if (read.ok) bytes += Buffer.byteLength(read.text, "utf8");
    contents.set(path, read);
  }
  return contents;
}

/** Attaches bounded content diffs to the listed changes (specs/shell-command-diffs.md). */
export async function attachChangeDiffs(
  context: ToolExecutionContext,
  root: string,
  head: string | undefined,
  before: Map<string, StatusEntry>,
  dirtyBefore: Map<string, ContentRead>,
  changes: Array<{ path: string; change: ChangeKind }>,
): Promise<ShellChangeDiscovery["files"]> {
  const files: ShellChangeDiscovery["files"] = [];
  let diffs = 0;
  let total = 0;
  for (const { path, change } of changes) {
    if (diffs >= SHELL_CHANGE_DIFF_MAX_FILES || total >= SHELL_CHANGE_DIFF_MAX_TOTAL_CHARS) {
      files.push({ path, change, diffUnavailable: "More changed files than this command shows diffs for." });
      continue;
    }
    const old = before.get(path);
    let previous: ContentRead;
    if (old) {
      previous = isDeleted(old.code) ? { ok: true, text: "" } : (dirtyBefore.get(path) ?? { ok: false, reason: "Too many files had uncommitted changes before the command to keep their contents." });
    } else if (change === "added") {
      previous = { ok: true, text: "" };
    } else {
      previous = head ? await readCommittedForDiff(context, root, head, path) : { ok: false, reason: "The committed version is unavailable." };
    }
    const next: ContentRead = change === "deleted" ? { ok: true, text: "" } : await readDiskForDiff(context, root, path);
    const problem = !previous.ok ? previous.reason : !next.ok ? next.reason : null;
    if (problem || !previous.ok || !next.ok) {
      files.push({ path, change, diffUnavailable: (problem ?? "The diff is unavailable.").slice(0, 256) });
      continue;
    }
    const patch = boundedPatch(path, previous.text, next.text, SHELL_CHANGE_DIFF_MAX_TOTAL_CHARS - total);
    if (!patch) {
      files.push({ path, change, diffUnavailable: previous.text === next.text ? "The content is the same as before the command." : "The diff calculation exceeded its time limit." });
      continue;
    }
    diffs += 1;
    total += patch.patch.length;
    files.push({ path, change, ...patch });
  }
  return files;
}

/** Starts discovery for one Bash call; `finish` returns the result to attach to the observation. */
export async function beginBashChangeDiscovery(input: BashInput, context: ToolExecutionContext) {
  // Background commands keep running after the call returns; nothing is attributed to them.
  const before = input.run_in_background ? undefined : await takeSnapshot(context);
  let dirtyBefore = new Map<string, ContentRead>();
  if (before?.ok) {
    const head = await runReadOnlyGit(context, ["rev-parse", "--verify", "-q", "HEAD"], { toolName: "Bash", maxBytes: 1024 });
    if (head.ok && head.exitCode === 0 && /^[0-9a-f]{40,64}$/u.test(head.stdout.trim())) before.head = head.stdout.trim();
    dirtyBefore = await readDirtyBefore(context, before);
  }
  return {
    async finish(eligible: boolean, ambiguous: boolean): Promise<ShellChangeDiscovery | undefined> {
      if (!before) return undefined;
      if (!before.ok) return before.reason.startsWith("The workspace is not a Git") ? undefined : { status: "unavailable", reason: before.reason, files: [] };
      if (!eligible || context.abortSignal.aborted) {
        return { status: "unavailable", reason: "The command was cancelled, timed out or ran again outside the sandbox; changes are not listed.", files: [] };
      }
      if (ambiguous) {
        return { status: "unavailable", reason: "Another shell invocation overlapped this command; changes are not attributed.", files: [] };
      }
      const after = await takeSnapshot(context);
      if (!after.ok) return { status: "unavailable", reason: after.reason, files: [] };
      if (after.root !== before.root) return { status: "unavailable", reason: "The Git work tree changed during the command.", files: [] };
      const changes = compareDiscoverySnapshots(before.entries, after.entries);
      const listed = changes.slice(0, SHELL_CHANGE_DISCOVERY_MAX_FILES);
      return {
        status: "ok",
        root: after.root,
        files: await attachChangeDiffs(context, after.root, before.head, before.entries, dirtyBefore, listed),
        ...(changes.length > SHELL_CHANGE_DISCOVERY_MAX_FILES ? { truncated: true } : {}),
      };
    },
  };
}
