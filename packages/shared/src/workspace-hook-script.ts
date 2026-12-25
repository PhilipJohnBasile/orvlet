import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, realpath, type FileHandle } from "node:fs/promises";
import { dirname, extname, isAbsolute, join, posix, relative, sep } from "node:path";
import {
  WORKSPACE_HOOK_EVENT_NAMES,
  type WorkspaceHookDefinition,
  type WorkspaceHookSourceInput,
} from "./workspace-hook-config.js";

/**
 * Direct entry-script content binding for workspace hooks (specs/hooks.md, row 3311).
 *
 * Identifies only unambiguously referenced direct entry scripts without attempting full shell
 * parsing. Results enter declaration digests and pre-dispatch verification without rewriting
 * the executed command.
 */
export type WorkspaceHookScriptState =
  | { kind: "file"; sha256: string }
  | { kind: "missing" }
  | { kind: "unverifiable" };

export interface WorkspaceHookScriptEntry {
  /** POSIX path relative to the execution working directory. */
  path: string;
  state: WorkspaceHookScriptState;
}

const SCRIPT_INTERPRETERS = new Set([
  "sh",
  "bash",
  "zsh",
  "node",
  "python",
  "python3",
  "ruby",
  "perl",
]);
const PROJECT_DIR_VARIABLES = ["ORVLET_PROJECT_DIR", "CLAUDE_PROJECT_DIR"] as const;
// Process hooks bypass the shell and expand `${VAR}` into a single argv token.
const PROCESS_PROJECT_DIR_PREFIXES = PROJECT_DIR_VARIABLES.map((name) => `\${${name}}/`);
// Command hooks run through a POSIX shell; only quoted `"$VAR"/` avoids splitting or shell expansion of cwd.
const COMMAND_PROJECT_DIR_PREFIXES = PROJECT_DIR_VARIABLES.map((name) => `"$${name}"/`);
const SAFE_COMMAND_TOKEN = /^[A-Za-z0-9_./@+=:,-]*$/u;
const SCRIPT_PATH_TOKEN = /^[A-Za-z0-9_./-]+$/u;
const MAX_SCRIPT_BYTES = 16 * 1024 * 1024;
const DISCOVERY_READ_BUDGET_MS = 5_000;
const MAX_CONCURRENT_SCRIPT_READS = 8;
const SCRIPT_READ_CHUNK_BYTES = 64 * 1024;

export function workspaceHookReviewItemId(
  sourceFileIndex: number,
  event: string,
  matcherIndex: number,
  hookIndex: number,
): string {
  return `workspace-hook-${sourceFileIndex}-${event}-${matcherIndex}-${hookIndex}`;
}

/** Identifies the direct entry script relative to execution cwd, or returns undefined if ambiguous. */
export function identifyWorkspaceHookScriptPath(
  hook: WorkspaceHookDefinition,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (hook.type === "process") {
    if (SCRIPT_INTERPRETERS.has(hook.command)) {
      const script = hook.args?.[0];
      if (script === undefined || script.startsWith("-")) return undefined;
      return normalizeScriptPath(script, PROCESS_PROJECT_DIR_PREFIXES, true);
    }
    if (platform === "win32" && !extname(hook.command)) return undefined;
    return normalizeScriptPath(hook.command, PROCESS_PROJECT_DIR_PREFIXES, false);
  }
  if (platform === "win32" || typeof hook.shell === "string") return undefined;
  // Split strictly on POSIX shell default ASCII space and tab so newlines and non-ASCII whitespace
  // stay inside tokens and are rejected by SAFE_COMMAND_TOKEN.
  const tokens = hook.command.replace(/^[ \t]+|[ \t]+$/gu, "").split(/[ \t]+/u);
  if (
    tokens.some(
      (token) => !SAFE_COMMAND_TOKEN.test(stripPrefix(token, COMMAND_PROJECT_DIR_PREFIXES).rest),
    )
  ) {
    return undefined;
  }
  const [first, second] = tokens;
  if (first === undefined) return undefined;
  if (SCRIPT_INTERPRETERS.has(first)) {
    if (second === undefined || second.startsWith("-")) return undefined;
    return normalizeScriptPath(second, COMMAND_PROJECT_DIR_PREFIXES, true);
  }
  return normalizeScriptPath(first, COMMAND_PROJECT_DIR_PREFIXES, false);
}

/**
 * True when `path` is, right now, a regular file (no symlink or junction) with the same device and
 * file id as the open handle. Used where the platform has no `O_NOFOLLOW` (Windows).
 */
async function namesOpenedFile(handle: FileHandle, path: string): Promise<boolean> {
  const [opened, named] = await Promise.all([handle.stat({ bigint: true }), lstat(path, { bigint: true })]);
  return named.isFile() && !named.isSymbolicLink() && named.dev === opened.dev && named.ino === opened.ino && opened.ino !== 0n;
}

/**
 * Opens and hashes a direct entry script directly from one verified file descriptor:
 * - Uses `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` to close the stat-to-open TOCTOU window and reject
 *   leaf symlinks and blocking FIFOs/devices.
 * - Verifies via `fstat` that the opened fd is a regular single-link file (`isFile()` and
 *   `nlink === 1`) within `MAX_SCRIPT_BYTES`, and that its parent directory resolves inside `cwd`.
 * - Hashes bytes directly from the opened fd and re-checks `isFile()` + `nlink === 1` after reading.
 */
export async function readWorkspaceHookScriptState(
  cwd: string,
  path: string,
  signal?: AbortSignal,
): Promise<WorkspaceHookScriptState> {
  if (signal?.aborted) return { kind: "unverifiable" };
  const absolutePath = join(cwd, path);
  const openFlags =
    constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  try {
    const handle = await open(absolutePath, openFlags);
    try {
      if (signal?.aborted) return { kind: "unverifiable" };
      const opened = await handle.stat();
      if (!opened.isFile() || opened.nlink !== 1 || opened.size > MAX_SCRIPT_BYTES) {
        return { kind: "unverifiable" };
      }
      // Windows has no O_NOFOLLOW, so the open above followed a leaf symlink or junction. The path
      // must name the very file that was opened, and be no link (specs/hooks.md).
      if (constants.O_NOFOLLOW === undefined && !(await namesOpenedFile(handle, absolutePath))) {
        return { kind: "unverifiable" };
      }
      // Reject symlinked intermediate directories that escape the workspace root.
      const [realCwd, realParent] = await Promise.all([
        realpath(cwd),
        realpath(dirname(absolutePath)),
      ]);
      const parentRel = relative(realCwd, realParent);
      if (
        parentRel !== "" &&
        (parentRel === ".." || parentRel.startsWith(`..${sep}`) || isAbsolute(parentRel))
      ) {
        return { kind: "unverifiable" };
      }

      const hash = createHash("sha256");
      const buffer = Buffer.allocUnsafe(SCRIPT_READ_CHUNK_BYTES);
      let position = 0;
      let total = 0;
      for (;;) {
        if (signal?.aborted) return { kind: "unverifiable" };
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
        if (bytesRead === 0) break;
        total += bytesRead;
        position += bytesRead;
        if (total > MAX_SCRIPT_BYTES) return { kind: "unverifiable" };
        hash.update(buffer.subarray(0, bytesRead));
      }
      if (signal?.aborted) return { kind: "unverifiable" };
      const after = await handle.stat();
      if (!after.isFile() || after.nlink !== 1) return { kind: "unverifiable" };
      return { kind: "file", sha256: hash.digest("hex") };
    } finally {
      await handle.close();
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (signal?.aborted || (code !== "ENOENT" && code !== "ENOTDIR")) return { kind: "unverifiable" };
    // Without O_NOFOLLOW a dangling symlink opens as ENOENT; the link itself still exists.
    if (constants.O_NOFOLLOW === undefined && (await lstat(absolutePath).then(() => true, () => false))) {
      return { kind: "unverifiable" };
    }
    return { kind: "missing" };
  }
}

/**
 * Reads all identifiable entry scripts for the discovered project hook sources under a bounded
 * concurrency limit and discovery deadline, indexed by `reviewItemId`.
 */
export async function readWorkspaceHookScriptStates(input: {
  workspacePath: string;
  sources: readonly WorkspaceHookSourceInput[];
  budgetMs?: number;
}): Promise<Map<string, WorkspaceHookScriptState>> {
  const pathsById = new Map<string, string>();
  for (const [sourceFileIndex, source] of input.sources.entries()) {
    for (const event of WORKSPACE_HOOK_EVENT_NAMES) {
      for (const [matcherIndex, matcher] of (source.hooks.events?.[event] ?? []).entries()) {
        for (const [hookIndex, hook] of matcher.hooks.entries()) {
          const path = identifyWorkspaceHookScriptPath(hook);
          if (path === undefined) continue;
          pathsById.set(
            workspaceHookReviewItemId(sourceFileIndex, event, matcherIndex, hookIndex),
            path,
          );
        }
      }
    }
  }
  const deadline = new AbortController();
  const unverifiable: WorkspaceHookScriptState = { kind: "unverifiable" };
  const expired = new Promise<WorkspaceHookScriptState>((resolveState) => {
    deadline.signal.addEventListener("abort", () => resolveState(unverifiable), { once: true });
  });
  const timer = setTimeout(() => deadline.abort(), input.budgetMs ?? DISCOVERY_READ_BUDGET_MS);
  try {
    const pending = [...new Set(pathsById.values())];
    const stateByPath = new Map<string, WorkspaceHookScriptState>();
    const worker = async () => {
      for (let path = pending.shift(); path !== undefined; path = pending.shift()) {
        stateByPath.set(
          path,
          await Promise.race([
            readWorkspaceHookScriptState(input.workspacePath, path, deadline.signal),
            expired,
          ]),
        );
      }
    };
    await Promise.all(
      Array.from({ length: Math.min(MAX_CONCURRENT_SCRIPT_READS, pending.length) }, worker),
    );
    const states = new Map<string, WorkspaceHookScriptState>();
    for (const [id, path] of pathsById) states.set(id, stateByPath.get(path) ?? unverifiable);
    return states;
  } finally {
    clearTimeout(timer);
    deadline.abort();
  }
}

function normalizeScriptPath(
  value: string,
  prefixes: readonly string[],
  allowBareName: boolean,
): string | undefined {
  const { rest, matched } = stripPrefix(value, prefixes);
  if (!matched && !rest.includes("/")) {
    // Bare names in direct command position resolve via PATH, not workspace files.
    if (!allowBareName) return undefined;
    // Bare names after an interpreter may be subcommands (e.g. `node inspect file.js`); require an extension.
    if (!extname(rest)) return undefined;
  }
  if (!SCRIPT_PATH_TOKEN.test(rest) || rest.startsWith("/")) return undefined;
  if (rest.split("/").includes("..")) return undefined;
  const normalized = posix.normalize(rest);
  return normalized === "." ? undefined : normalized;
}

function stripPrefix(
  value: string,
  prefixes: readonly string[],
): { rest: string; matched: boolean } {
  const prefix = prefixes.find((candidate) => value.startsWith(candidate));
  return prefix
    ? { rest: value.slice(prefix.length), matched: true }
    : { rest: value, matched: false };
}
