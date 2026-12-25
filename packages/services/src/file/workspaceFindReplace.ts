// Find in files and replace on the Host that owns the workspace (specs/find-in-files.md). The scan
// reads the project's file index (the `@` picker's, with .orvletignore and default exclusions),
// drops what Git ignores in a repository (Git runs contained: no fsmonitor, no hooks), skips files
// that may contain secrets, symbolic links, binaries and files over 2 MB, and is bounded in files,
// bytes and time and cancellable. The user's expression runs only in a worker thread with a time
// budget per file. Replace writes through the editor's save path (content-hash precondition, atomic
// rename) and never through a link; undo restores only files still holding what the replacement
// wrote. The undo journal is in memory, bounded, and ends with the Host.

import { createHash, randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import {
  WORKSPACE_FIND_MAX_BYTES,
  WORKSPACE_FIND_MAX_FILES,
  WORKSPACE_FIND_MAX_MATCHES,
  WORKSPACE_FIND_MAX_MATCHES_PER_FILE,
  WORKSPACE_FIND_MAX_MS,
  WORKSPACE_REGEX_FILE_BUDGET_MS,
  buildWorkspaceFindMatcher,
  buildWorkspaceIncludeFilter,
  isSecretFilePath,
  type WorkspaceFileEntry,
  type WorkspaceFindFile,
  type WorkspaceFindMatch,
  type WorkspaceFindRequest,
  type WorkspaceFindResult,
  type WorkspaceFindStop,
  type WorkspaceReplaceFileOutcome,
  type WorkspaceReplaceRequest,
  type WorkspaceReplaceResult,
  type WorkspaceUndoReplaceRequest,
  type WorkspaceUndoReplaceResult,
} from "@orvlet/shared";
import {
  ExtractionTimeoutError,
  createExtractionWorkerClient,
  type ExtractionWorkerClient,
} from "../extraction/extractionWorkerClient.js";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  DEADLINE,
  checkPlainFile,
  gitVisiblePaths,
  insideGitRepository,
  type GitVisiblePaths,
  isText,
  mapLimited,
  readPlainFile,
  withinDeadline,
} from "./workspaceFindFiles.js";
import type { WorkspaceTextFileEditor } from "./workspaceTextFileEdit.js";

export { readPlainFile } from "./workspaceFindFiles.js";

const logger = createServiceLogger("workspace-find-replace");
const READ_CONCURRENCY = 8;
const UNDO_MAX_ENTRIES = 10;
const UNDO_MAX_BYTES = 20 * 1024 * 1024;
const SLOW_EXPRESSION_MESSAGE = "The expression took too long on this file. Simplify it and try again.";
const LINK_MESSAGE = "The file is reached through a symbolic link, so it is not changed.";
const SECRET_MESSAGE = "The file may contain secrets.";

export interface WorkspaceFindLimits {
  maxFiles: number;
  maxBytes: number;
  maxMs: number;
  fileBudgetMs: number;
}

const DEFAULT_LIMITS: WorkspaceFindLimits = {
  maxFiles: WORKSPACE_FIND_MAX_FILES,
  maxBytes: WORKSPACE_FIND_MAX_BYTES,
  maxMs: WORKSPACE_FIND_MAX_MS,
  fileBudgetMs: WORKSPACE_REGEX_FILE_BUDGET_MS,
};

interface UndoEntry {
  workspaceKey: string;
  bytes: number;
  files: Array<{ path: string; previous: string; writtenSha256: string }>;
}

export interface WorkspaceFindReplace {
  find(request: WorkspaceFindRequest): Promise<WorkspaceFindResult>;
  /** Stops a running search; it then answers `cancelled`. Unknown ids are ignored. */
  cancelFind(searchId: string): void;
  replace(request: WorkspaceReplaceRequest): Promise<WorkspaceReplaceResult>;
  undo(request: WorkspaceUndoReplaceRequest): Promise<WorkspaceUndoReplaceResult>;
}

export function createWorkspaceFindReplace(deps: {
  /** The file index; `signal` gives up the wait (the shared scan stops once nobody else waits). */
  listFiles(rootPath: string, workspaceIdentity?: string, signal?: AbortSignal): Promise<WorkspaceFileEntry[]>;
  editor: WorkspaceTextFileEditor;
  /** The worker the expression runs in (its own by default). */
  regexWorker?: ExtractionWorkerClient;
  limits?: Partial<WorkspaceFindLimits>;
}): WorkspaceFindReplace {
  const journal = new Map<string, UndoEntry>();
  const running = new Map<string, AbortController>();
  const limits = { ...DEFAULT_LIMITS, ...deps.limits };
  let ownWorker: ExtractionWorkerClient | undefined;
  const regexWorker = (): ExtractionWorkerClient => deps.regexWorker ?? (ownWorker ??= createExtractionWorkerClient());

  const remember = (entry: UndoEntry): string | null => {
    if (entry.files.length === 0 || entry.bytes > UNDO_MAX_BYTES) return null;
    const id = randomUUID();
    journal.set(id, entry);
    let total = [...journal.values()].reduce((sum, value) => sum + value.bytes, 0);
    for (const [key, value] of journal) {
      if (journal.size <= UNDO_MAX_ENTRIES && total <= UNDO_MAX_BYTES) break;
      if (key === id) continue;
      journal.delete(key);
      total -= value.bytes;
    }
    return id;
  };

  const find = async (request: WorkspaceFindRequest): Promise<WorkspaceFindResult> => {
    const matcher = buildWorkspaceFindMatcher(request);
    if (!matcher.ok) return { status: "invalid", message: matcher.message };
    const controller = new AbortController();
    const searchId = request.searchId;
    if (searchId) {
      running.get(searchId)?.abort();
      running.set(searchId, controller);
    }
    try {
      return await scan(request, matcher.regex, controller.signal);
    } finally {
      if (searchId && running.get(searchId) === controller) running.delete(searchId);
    }
  };

  const scan = async (request: WorkspaceFindRequest, regex: RegExp, signal: AbortSignal): Promise<WorkspaceFindResult> => {
    // One deadline for the whole search: Git, the listing, worker start-up and every file.
    const deadline = Date.now() + limits.maxMs;
    const remaining = (): number => deadline - Date.now();
    const include = buildWorkspaceIncludeFilter(request.include);
    const root = request.workspaceRoot;
    const skipped = { secret: 0, binary: 0, tooLarge: 0, unreadable: 0, symlink: 0 };
    const found = new Map<string, WorkspaceFindFile>();
    let matchCount = 0;
    let searchedFiles = 0;
    // Files taken up by the scan (claimed before reading, so parallel reads never exceed the bound).
    let claimedFiles = 0;
    let readBytes = 0;
    let stopped: WorkspaceFindStop | undefined;
    let slowFile: string | undefined;
    let gitIgnoreUnknown = false;
    const stop = (reason: WorkspaceFindStop): false => {
      stopped ??= reason;
      return false;
    };
    const result = (): WorkspaceFindResult => {
      const files = [...found.values()].sort((left, right) => left.relativePath.localeCompare(right.relativePath));
      const matchTotal = files.reduce((sum, file) => sum + file.total, 0);
      const truncated = stopped !== undefined || files.some((file) => file.truncated);
      logger.info(undefined, "Find in files", { files: files.length, matches: matchCount, searched: searchedFiles, stopped: stopped ?? "none" });
      return {
        status: "ok",
        files,
        matchCount,
        matchTotal,
        searchedFiles,
        skipped,
        truncated,
        ...(stopped ? { stopped } : {}),
        ...(slowFile ? { slowFile } : {}),
        ...(gitIgnoreUnknown ? { gitIgnoreUnknown: true } : {}),
      };
    };

    // The listing gives up at the deadline or on cancel (the shared scan stops if nobody else waits).
    const listing = new AbortController();
    const stopListing = (): void => listing.abort();
    signal.addEventListener("abort", stopListing, { once: true });
    const listingTimer = setTimeout(stopListing, Math.max(0, remaining()));
    let listed: WorkspaceFileEntry[] | typeof DEADLINE;
    let git: GitVisiblePaths;
    let realRoot: string;
    let inRepository: boolean;
    try {
      [listed, git, realRoot, inRepository] = await Promise.all([
        // Also raced against the deadline, for a listing that does not honour the signal.
        withinDeadline(
          deps.listFiles(root, request.workspaceIdentity, listing.signal).catch((error: unknown): typeof DEADLINE => {
            if (listing.signal.aborted) return DEADLINE as typeof DEADLINE;
            throw error;
          }),
          remaining(),
        ),
        gitVisiblePaths(root, remaining()),
        realpath(root),
        insideGitRepository(root),
      ]);
    } finally {
      clearTimeout(listingTimer);
      signal.removeEventListener("abort", stopListing);
    }
    if (signal.aborted) return { status: "cancelled" };
    if (listed === DEADLINE) {
      stop("timeLimit");
      return result();
    }
    // Git did not list the files in time: stop rather than search what it would have ignored.
    if (inRepository && git.kind === "timedOut") {
      stop("ignoreRulesTimedOut");
      return result();
    }
    // In a repository whose ignore rules could not be read, ignored files may be searched.
    gitIgnoreUnknown = inRepository && git.kind === "failed";
    const gitVisible = git.kind === "ok" ? git.paths : null;
    const candidates = listed.filter(
      (entry) =>
        entry.type === "file" &&
        include(entry.relativePath) &&
        (!gitVisible || gitVisible.has(entry.relativePath.replace(/\\/gu, "/"))),
    );
    await mapLimited(candidates, READ_CONCURRENCY, async (entry) => {
      if (signal.aborted || stopped) return false;
      if (matchCount >= WORKSPACE_FIND_MAX_MATCHES) return stop("matchLimit");
      if (remaining() <= 0) return stop("timeLimit");
      if (claimedFiles >= limits.maxFiles) return stop("fileLimit");
      claimedFiles += 1;
      if (readBytes >= limits.maxBytes) return stop("byteLimit");
      if (isSecretFilePath(entry.relativePath)) {
        skipped.secret += 1;
        return true;
      }
      const plain = await checkPlainFile(root, realRoot, entry.path);
      if (!plain.ok) {
        if (plain.reason === "secret") skipped.secret += 1;
        else if (plain.reason === "missing") skipped.unreadable += 1;
        else if (plain.reason !== "notFile") skipped.symlink += 1;
        return true;
      }
      const read = await readPlainFile(entry.path);
      if (read.kind !== "ok") {
        if (read.kind === "link") skipped.symlink += 1;
        else if (read.kind === "unreadable") skipped.unreadable += 1;
        else if (read.kind === "tooLarge") skipped.tooLarge += 1;
        return true;
      }
      const { bytes, mtimeMs } = read;
      readBytes += bytes.length;
      if (!isText(bytes)) {
        skipped.binary += 1;
        return true;
      }
      if (signal.aborted || stopped) return false;
      searchedFiles += 1;
      // Each file gets the smaller of its own budget and what is left of the search's.
      const left = remaining();
      if (left <= 0) return stop("timeLimit");
      const budget = Math.min(limits.fileBudgetMs, left);
      const deadlineControl = new AbortController();
      const onAbort = (): void => deadlineControl.abort();
      signal.addEventListener("abort", onAbort, { once: true });
      // The worker may still be starting: the search deadline covers that time too.
      const timer = setTimeout(() => deadlineControl.abort(), left);
      let outcome: { matches: WorkspaceFindMatch[]; total: number };
      try {
        outcome = await regexWorker().run(
          {
            kind: "regexFind",
            source: regex.source,
            flags: regex.flags,
            text: bytes.toString("utf8"),
            limit: WORKSPACE_FIND_MAX_MATCHES_PER_FILE,
          },
          budget,
          deadlineControl.signal,
        );
      } catch (error) {
        if (signal.aborted) return false;
        if (deadlineControl.signal.aborted) return stop("timeLimit");
        if (error instanceof ExtractionTimeoutError) {
          if (budget < limits.fileBudgetMs) return stop("timeLimit");
          slowFile = plain.relativePath;
          return stop("slowExpression");
        }
        skipped.unreadable += 1;
        return true;
      } finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
      }
      if (outcome.total > 0) {
        // Counted when the file's result is in, so parallel files never list more than the cap.
        const room = Math.min(WORKSPACE_FIND_MAX_MATCHES_PER_FILE, WORKSPACE_FIND_MAX_MATCHES - matchCount);
        if (room <= 0) return stop("matchLimit");
        const matches = outcome.matches.slice(0, room);
        matchCount += matches.length;
        found.set(entry.path, {
          path: entry.path,
          relativePath: entry.relativePath,
          version: { sha256: createHash("sha256").update(bytes).digest("hex"), size: bytes.length, mtimeMs },
          matches,
          total: outcome.total,
          truncated: outcome.total > matches.length,
        });
      }
      return true;
    });
    if (signal.aborted) return { status: "cancelled" };
    return result();
  };

  const replace = async (request: WorkspaceReplaceRequest): Promise<WorkspaceReplaceResult> => {
    const matcher = buildWorkspaceFindMatcher(request);
    if (!matcher.ok) return { status: "invalid", message: matcher.message };
    const realRoot = await realpath(request.workspaceRoot);
    const outcomes: WorkspaceReplaceFileOutcome[] = [];
    const undo: UndoEntry = { workspaceKey: request.workspaceIdentity?.trim() || request.workspaceRoot, bytes: 0, files: [] };
    let replacements = 0;
    for (const file of request.files) {
      const plain = isSecretFilePath(file.path)
        ? ({ ok: false, reason: "secret" } as const)
        : await checkPlainFile(request.workspaceRoot, realRoot, file.path);
      if (!plain.ok) {
        const message =
          plain.reason === "secret"
            ? SECRET_MESSAGE
            : plain.reason === "link"
              ? LINK_MESSAGE
              : plain.reason === "missing"
                ? "The file does not exist."
                : plain.reason === "notFile"
                  ? "Only regular files are changed."
                  : "The file is not in this project.";
        outcomes.push({ path: file.path, status: "refused", replacements: 0, message });
        continue;
      }
      const current = await deps.editor.read({ workspaceRoot: request.workspaceRoot, path: file.path });
      if (current.status !== "ok") {
        outcomes.push({ path: file.path, status: "refused", replacements: 0, message: current.message });
        continue;
      }
      if (current.version.sha256 !== file.expectedSha256) {
        outcomes.push({ path: file.path, status: "changed", replacements: 0, message: "The file changed since the search." });
        continue;
      }
      let next: { text: string; replacements: number };
      try {
        next = await regexWorker().run(
          {
            kind: "regexReplace",
            source: matcher.regex.source,
            flags: matcher.regex.flags,
            text: current.content,
            replacement: request.replacement,
          },
          limits.fileBudgetMs,
        );
      } catch (error) {
        const message = error instanceof ExtractionTimeoutError ? SLOW_EXPRESSION_MESSAGE : "The replacement could not be computed.";
        outcomes.push({ path: file.path, status: "refused", replacements: 0, message });
        continue;
      }
      if (next.replacements === 0 || next.text === current.content) {
        outcomes.push({ path: file.path, status: "unchanged", replacements: 0 });
        continue;
      }
      // Checked again right before the write: never replace through a link made meanwhile.
      if (!(await checkPlainFile(request.workspaceRoot, realRoot, file.path)).ok) {
        outcomes.push({ path: file.path, status: "refused", replacements: 0, message: LINK_MESSAGE });
        continue;
      }
      const written = await deps.editor.write({
        workspaceRoot: request.workspaceRoot,
        path: file.path,
        content: next.text,
        expectedSha256: file.expectedSha256,
      });
      if (written.status !== "saved") {
        outcomes.push({
          path: file.path,
          status: written.status === "conflict" ? "changed" : "refused",
          replacements: 0,
          message: written.status === "conflict" ? "The file changed since the search." : written.message,
        });
        continue;
      }
      replacements += next.replacements;
      undo.files.push({ path: file.path, previous: current.content, writtenSha256: written.version.sha256 });
      undo.bytes += Buffer.byteLength(current.content, "utf8");
      outcomes.push({ path: file.path, status: "replaced", replacements: next.replacements });
    }
    logger.info(undefined, "Replace in files", { files: undo.files.length, replacements });
    return { status: "ok", replaceId: remember(undo), files: outcomes, replacements };
  };

  const undoReplace = async (request: WorkspaceUndoReplaceRequest): Promise<WorkspaceUndoReplaceResult> => {
    const entry = journal.get(request.replaceId);
    const key = request.workspaceIdentity?.trim() || request.workspaceRoot;
    if (!entry || entry.workspaceKey !== key) {
      return { status: "unknown", message: "This replacement can no longer be undone (the Host restarted or newer replacements pushed it out)." };
    }
    journal.delete(request.replaceId);
    const realRoot = await realpath(request.workspaceRoot);
    const restored: string[] = [];
    const skipped: Array<{ path: string; message: string }> = [];
    for (const file of entry.files) {
      if (!(await checkPlainFile(request.workspaceRoot, realRoot, file.path)).ok) {
        skipped.push({ path: file.path, message: LINK_MESSAGE });
        continue;
      }
      const written = await deps.editor.write({
        workspaceRoot: request.workspaceRoot,
        path: file.path,
        content: file.previous,
        expectedSha256: file.writtenSha256,
      });
      if (written.status === "saved") restored.push(file.path);
      else skipped.push({ path: file.path, message: written.status === "conflict" ? "The file changed after the replacement." : written.message });
    }
    return { status: "ok", restored, skipped };
  };

  return {
    find,
    cancelFind: (searchId) => running.get(searchId)?.abort(),
    replace,
    undo: undoReplace,
  };
}
