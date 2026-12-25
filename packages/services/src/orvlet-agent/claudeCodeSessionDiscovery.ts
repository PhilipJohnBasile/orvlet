/**
 * Claude Code session discovery + Host staging (specs/conversation-import-wizard.md, row 1623
 * second slice). Discovery lists candidate session files without opening content; staging reads
 * each chosen file once for parsing, delegates to the pure shared planner, and proves the source
 * stayed byte-identical by re-hashing it. Nothing here writes, copies, or creates a session.
 */
import { constants } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import * as zlib from "node:zlib";
import {
  CLAUDE_CODE_IMPORT_MAX_TOTAL_CHARS,
  type ClaudeCodeImportPlan,
} from "@orvlet/shared/claude-code-session-import";
import {
  planConversationImport,
  type ConversationImportSource,
} from "@orvlet/shared/conversation-import-sources";

export interface DiscoveredClaudeCodeSession {
  /** Absolute path of the session file. */
  path: string;
  /** The candidate root this file was found under. */
  root: string;
  /** Path relative to `root` ("." when the root itself is the file). */
  relativePath: string;
  /** `<sessionId>.jsonl` base name. */
  fileName: string;
  /** First path segment under the root (the `~/.claude/projects/<slug>` slug), when present. */
  projectSlug: string | undefined;
  sizeBytes: number;
  mtimeMs: number;
}

export interface ClaudeCodeDiscovery {
  /** Sorted by absolute path. */
  sessions: DiscoveredClaudeCodeSession[];
  /** Roots that do not exist (or are unreadable); discovery of other roots still succeeds. */
  missingRoots: string[];
}

export interface StagedClaudeCodeFile {
  path: string;
  fileName: string;
  sizeBytes: number;
  sha256Before: string;
  sha256After: string;
  /** True only when the before/after hashes (and thus the bytes) are identical. */
  sourceByteIdentical: boolean;
}

export interface ClaudeCodeStagingResult {
  plan: ClaudeCodeImportPlan;
  /** Dedupe keys of the bundles staged by this call, in staging order. */
  newDedupeKeys: string[];
  files: StagedClaudeCodeFile[];
}

/** Default discovery roots: the on-disk Claude Code projects directory. */
export function defaultClaudeCodeProjectRoots(homeDir: string = homedir()): string[] {
  return [join(homeDir, ".claude", "projects")];
}

/**
 * Default Codex roots (openai/codex `codex-rs/rollout`: `SESSIONS_SUBDIR = "sessions"` and
 * `ARCHIVED_SESSIONS_SUBDIR = "archived_sessions"` under the Codex home, which is
 * `$CODEX_HOME` when it is an absolute path, else `~/.codex`).
 */
export function defaultCodexSessionRoots(
  homeDir: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const configured = env.CODEX_HOME?.trim();
  const codexHome = configured && isAbsolute(configured) ? configured : join(homeDir, ".codex");
  return [join(codexHome, "sessions"), join(codexHome, "archived_sessions")];
}

/**
 * Default legacy ZCode Agent roots: task snapshots under `~/.zcode/v2/sessions` and the
 * upstream backup copy `~/.zcode-bak/v2/sessions` (zai-org/ZCode
 * docs/migration/legacy-session-restore-skill.md).
 */
export function defaultZcodeLegacySessionRoots(homeDir: string = homedir()): string[] {
  return [join(homeDir, ".zcode", "v2", "sessions"), join(homeDir, ".zcode-bak", "v2", "sessions")];
}

/**
 * The current ZCode CLI session database (zai-org/ZCode
 * `apps/zcode-cli/packages/adapters/src/storage/session-store/paths.ts`:
 * `~/.zcode/cli/db/db.sqlite`). Read only through a private copy (zcodeSessionDatabase.ts).
 */
export function defaultZcodeSessionDatabasePath(homeDir: string = homedir()): string {
  return join(homeDir, ".zcode", "cli", "db", "db.sqlite");
}
export const ZCODE_SESSION_DATABASE_FILE_NAME = "db.sqlite";

/**
 * Default Pi session roots: `<PI_CODING_AGENT_DIR or ~/.pi/agent>/sessions` with nested
 * `.jsonl` session files (specs/other-agent-usage.md documents the same home and layout for Pi's
 * usage history). Pi's own harness state lives under the same folder when Orvlet launches it.
 */
export function defaultPiSessionRoots(
  homeDir: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const configured = env.PI_CODING_AGENT_DIR?.trim();
  const piHome = configured && isAbsolute(configured) ? configured : join(homeDir, ".pi", "agent");
  return [join(piHome, "sessions")];
}

type ZstdDecompress = (buffer: Buffer, options?: zlib.ZlibOptions) => Buffer;
/** Node's built-in zstd decoder (Node 22.15+/23.8+), when this runtime has it. */
export function zstdDecoder(): ZstdDecompress | undefined {
  const candidate = (zlib as unknown as { zstdDecompressSync?: ZstdDecompress }).zstdDecompressSync;
  return typeof candidate === "function" ? candidate : undefined;
}

const isSessionFileName = (name: string) => name.toLowerCase().endsWith(".jsonl");
/** Codex rollouts are `rollout-<timestamp>-<id>.jsonl`; `.jsonl.zst` copies are compressed. */
export const isCodexRolloutFileName = (name: string) =>
  name.startsWith("rollout-") && name.endsWith(".jsonl");
export const isCompressedCodexRollout = (name: string) =>
  name.startsWith("rollout-") && name.endsWith(".jsonl.zst");
/** Legacy ZCode snapshots are `<taskId>.json`; `<taskId>.deleted.json` are deleted tasks. */
export const isZcodeSnapshotFileName = (name: string) =>
  name.toLowerCase().endsWith(".json") && !name.toLowerCase().endsWith(".deleted.json");
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

export interface SessionFileMatcher {
  isSession: (name: string) => boolean;
  /** Counted as seen-but-unsupported; never listed or opened. */
  isUnsupported?: (name: string) => boolean;
  /** A file accepted only when it is itself a discovery root (the ZCode database). */
  isRootFile?: (name: string) => boolean;
}

/**
 * Codex rollouts. `.jsonl.zst` copies are listed when this runtime can decode zstd (staging
 * decompresses them in memory, never on disk); otherwise they are counted as unsupported.
 */
export function codexSessionMatcher(
  canDecodeZstd: boolean = zstdDecoder() !== undefined,
): SessionFileMatcher {
  return canDecodeZstd
    ? { isSession: (name) => isCodexRolloutFileName(name) || isCompressedCodexRollout(name) }
    : { isSession: isCodexRolloutFileName, isUnsupported: isCompressedCodexRollout };
}
export const CODEX_SESSION_MATCHER: SessionFileMatcher = codexSessionMatcher();
export const ZCODE_SESSION_MATCHER: SessionFileMatcher = {
  isSession: isZcodeSnapshotFileName,
  isRootFile: (name) => name === ZCODE_SESSION_DATABASE_FILE_NAME,
};
/** Pi stores one JSONL session per file; its project folder is the first path segment. */
export const PI_SESSION_MATCHER: SessionFileMatcher = { isSession: isSessionFileName };
const CLAUDE_SESSION_MATCHER: SessionFileMatcher = { isSession: isSessionFileName };

async function collectSessions(
  root: string,
  dir: string,
  out: DiscoveredClaudeCodeSession[],
  matcher: SessionFileMatcher,
  counts: { unsupported: number },
): Promise<void> {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      await collectSessions(root, path, out, matcher, counts);
    } else if (entry.isFile() && matcher.isUnsupported?.(entry.name)) {
      counts.unsupported += 1;
    } else if (entry.isFile() && matcher.isSession(entry.name)) {
      const info = await stat(path);
      const relativePath = relative(root, path);
      const [firstSegment] = relativePath.split(sep);
      out.push({
        path,
        root,
        relativePath,
        fileName: entry.name,
        projectSlug:
          firstSegment && firstSegment !== relativePath ? firstSegment : undefined,
        sizeBytes: info.size,
        mtimeMs: info.mtimeMs,
      });
    }
  }
}

/**
 * Lists Claude Code session files under candidate roots using only directory listing and stat:
 * no file content is opened or parsed, and nothing is mutated. A missing root is reported in
 * `missingRoots`; a root that is itself a `.jsonl` file counts as one discovered session.
 */
export async function discoverClaudeCodeSessions(
  roots: readonly string[],
): Promise<ClaudeCodeDiscovery> {
  const { sessions, missingRoots } = await discoverSessionFiles(roots, CLAUDE_SESSION_MATCHER);
  return { sessions, missingRoots };
}

/**
 * The same stat-only discovery for any source's file-name rule (Codex rollouts, legacy ZCode
 * snapshots). `unsupportedFiles` counts matcher-rejected session-shaped files.
 */
export async function discoverSessionFiles(
  roots: readonly string[],
  matcher: SessionFileMatcher,
): Promise<ClaudeCodeDiscovery & { unsupportedFiles: number }> {
  const sessions: DiscoveredClaudeCodeSession[] = [];
  const missingRoots: string[] = [];
  const counts = { unsupported: 0 };
  for (const root of roots) {
    if (!isAbsolute(root)) throw new Error("Discovery roots must be absolute paths.");
    const info = await stat(root).catch(() => undefined);
    if (!info) {
      missingRoots.push(root);
      continue;
    }
    if (info.isFile()) {
      if (matcher.isSession(basename(root)) || matcher.isRootFile?.(basename(root)))
        sessions.push({
          path: root,
          root,
          relativePath: ".",
          fileName: basename(root),
          projectSlug: undefined,
          sizeBytes: info.size,
          mtimeMs: info.mtimeMs,
        });
      continue;
    }
    if (!info.isDirectory()) {
      missingRoots.push(root);
      continue;
    }
    await collectSessions(root, root, sessions, matcher, counts);
  }
  sessions.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { sessions, missingRoots, unsupportedFiles: counts.unsupported };
}

/**
 * The text a staged file is planned from. A Codex `.jsonl.zst` rollout is decompressed in
 * memory with Node's zstd decoder, bounded by the 20 MiB import limit (a larger or corrupt
 * stream refuses the file); every other file is its UTF-8 bytes.
 */
function decodeSessionText(
  path: string,
  bytes: Buffer,
  importSource: ConversationImportSource | undefined,
): string {
  if (importSource !== "codex" || !isCompressedCodexRollout(basename(path)))
    return bytes.toString("utf8");
  const decode = zstdDecoder();
  if (!decode) throw new Error("This Host cannot decode compressed (.jsonl.zst) rollouts.");
  let decoded: Buffer;
  try {
    decoded = decode(bytes, { maxOutputLength: CLAUDE_CODE_IMPORT_MAX_TOTAL_CHARS });
  } catch (error) {
    throw new Error(
      error instanceof RangeError
        ? "The compressed rollout expands beyond the 20 MiB import limit; it was refused."
        : "The compressed rollout could not be decoded; it was refused whole.",
    );
  }
  return decoded.toString("utf8");
}

/** One full read of a chosen file, opened read-only and never written back. */
async function readSourceBytes(path: string): Promise<Buffer> {
  const handle = await open(path, constants.O_RDONLY);
  try {
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

/**
 * Stages chosen session files into an import plan without persisting anything. Each file is read
 * once for parsing and re-read afterwards only to hash it; a file whose bytes changed while
 * staging is refused and contributes zero staged bundles. Malformed files keep the shared
 * planner's whole-file refusal. Re-staging with the first run's keys in `alreadyImportedKeys`
 * yields zero new bundles.
 */
export async function stageClaudeCodeSessionFiles(
  paths: readonly string[],
  options: {
    alreadyImportedKeys?: ReadonlySet<string>;
    now?: Date;
    /** Which converter plans the files; absent means Claude Code. */
    importSource?: ConversationImportSource;
  } = {},
): Promise<ClaudeCodeStagingResult> {
  const seen = new Set(options.alreadyImportedKeys ?? []);
  const plan: ClaudeCodeImportPlan = { toImport: [], skippedKeys: [], refused: [] };
  const files: StagedClaudeCodeFile[] = [];
  const now = options.now ?? new Date();
  for (const path of paths) {
    if (!isAbsolute(path)) throw new Error("Staged session paths must be absolute paths.");
    const fileName = basename(path);
    let before: Buffer;
    try {
      before = await readSourceBytes(path);
    } catch {
      plan.refused.push({ name: path, error: "The session file could not be read." });
      continue;
    }
    const staged: StagedClaudeCodeFile = {
      path,
      fileName,
      sizeBytes: before.length,
      sha256Before: sha256(before),
      sha256After: "",
      sourceByteIdentical: false,
    };
    let sourceText: string;
    try {
      sourceText = decodeSessionText(path, before, options.importSource);
    } catch (error) {
      // Decoding only reads the bytes already in memory; the source was not touched.
      files.push({ ...staged, sha256After: staged.sha256Before, sourceByteIdentical: true });
      plan.refused.push({
        name: path,
        error: error instanceof Error ? error.message : "The session file could not be decoded.",
      });
      continue;
    }
    const single = planConversationImport(
      options.importSource ?? "claude-code",
      [{ name: path, text: sourceText }],
      seen,
      now,
    );
    let after: Buffer | undefined;
    try {
      after = await readSourceBytes(path);
    } catch {
      after = undefined;
    }
    staged.sha256After = after ? sha256(after) : "";
    staged.sourceByteIdentical =
      after !== undefined &&
      after.length === before.length &&
      staged.sha256After === staged.sha256Before;
    files.push(staged);
    if (!staged.sourceByteIdentical) {
      plan.refused.push({
        name: path,
        error: "The session file changed while it was being staged; nothing was staged from it.",
      });
      continue;
    }
    plan.toImport.push(...single.toImport);
    plan.skippedKeys.push(...single.skippedKeys);
    plan.refused.push(...single.refused);
    for (const converted of single.toImport) seen.add(converted.dedupeKey);
  }
  return { plan, newDedupeKeys: plan.toImport.map((item) => item.dedupeKey), files };
}
