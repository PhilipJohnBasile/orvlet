/**
 * Conversation import wizard parts (specs/conversation-import-wizard.md, "Seventh slice"): the
 * dedupe that keeps one source session one task across import paths (the shared ledger, the
 * onboarding Sessions step's deterministic Claude task ids, this owner's memory), and staging
 * the current ZCode database as one preview row per session from one private-copy read.
 */
import { basename } from "node:path";
import type { ClaudeCodeSessionPreviewFile } from "@orvlet/shared/claude-code-session-import-wizard";
import {
  conversationImportIdentity,
  convertZcodeDatabaseSessionStrict,
  type ConversationImportSource,
  type ConvertedConversation,
} from "@orvlet/shared/conversation-import-sources";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type {
  ConversationImportLedger,
  ConversationImportLedgerEntry,
} from "./conversationImportLedger.js";
import { readZcodeSessionDatabase, type ZcodeDatabaseRead } from "./zcodeSessionDatabase.js";
import {
  CODEX_SESSION_MATCHER,
  PI_SESSION_MATCHER,
  ZCODE_SESSION_MATCHER,
  defaultClaudeCodeProjectRoots,
  defaultCodexSessionRoots,
  defaultPiSessionRoots,
  defaultZcodeLegacySessionRoots,
  defaultZcodeSessionDatabasePath,
  discoverClaudeCodeSessions,
  discoverSessionFiles,
} from "./claudeCodeSessionDiscovery.js";

const logger = createServiceLogger("conversationImport.wizard");

/** ZCode roots: legacy task snapshots plus the current CLI session database. */
export function defaultZcodeSourceRoots(): string[] {
  return [...defaultZcodeLegacySessionRoots(), defaultZcodeSessionDatabasePath()];
}

/** Stat-only discovery for one source under its Host-chosen roots. */
export async function discoverSourceFiles(
  importSource: ConversationImportSource,
  deps: {
    roots?: readonly string[];
    sourceRoots?: Partial<Record<Exclude<ConversationImportSource, "claude-code">, readonly string[]>>;
    discover?: typeof discoverClaudeCodeSessions;
  },
) {
  if (importSource === "codex")
    return discoverSessionFiles(deps.sourceRoots?.codex ?? defaultCodexSessionRoots(), CODEX_SESSION_MATCHER);
  if (importSource === "pi")
    return discoverSessionFiles(deps.sourceRoots?.pi ?? defaultPiSessionRoots(), PI_SESSION_MATCHER);
  if (importSource === "zcode")
    return discoverSessionFiles(deps.sourceRoots?.zcode ?? defaultZcodeSourceRoots(), ZCODE_SESSION_MATCHER);
  const found = await (deps.discover ?? discoverClaudeCodeSessions)(
    deps.roots ?? defaultClaudeCodeProjectRoots(),
  );
  return { ...found, unsupportedFiles: 0 };
}

export type PreviewRowBase = Pick<
  ClaudeCodeSessionPreviewFile,
  "path" | "fileName" | "sizeBytes" | "sourceByteIdentical"
>;
/** Adds one converted session as a preview row (or a skipped row when it was imported already). */
export type AddConverted = (
  converted: ConvertedConversation,
  identity: string,
  row: PreviewRowBase,
  extraWarnings?: readonly string[],
  sourceSessionId?: string,
) => Promise<void>;

export interface ImportDedupeDeps {
  ledger?: ConversationImportLedger;
  taskExists?: (entry: ConversationImportLedgerEntry) => Promise<boolean>;
  sessionsStepTask?: (cwd: string, sessionId: string) => Promise<string | undefined>;
  now: () => number;
}

/** One source session, one task: the ledger plus this owner's memory of applied identities. */
export function createImportDedupe(deps: ImportDedupeDeps) {
  /** Import identities applied during this owner's lifetime (the ledger is the durable copy). */
  const importedIdentities = new Set<string>();
  async function recordImport(
    identity: string,
    taskId: string,
    target: { workspacePath: string; workspaceIdentity?: string },
  ): Promise<void> {
    importedIdentities.add(identity);
    await deps.ledger
      ?.record({
        identity,
        taskId,
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity?.trim() ? { workspaceIdentity: target.workspaceIdentity.trim() } : {}),
        via: "wizard",
        importedAt: deps.now(),
      })
      .catch((error: unknown) =>
        logger.warn(undefined, "The conversation import ledger could not record an import.", error),
      );
  }
  /** Why this source session must not become a second task, or undefined when it may import. */
  async function priorImport(
    identity: string,
    importSource: ConversationImportSource,
    converted: ConvertedConversation,
    sourceSessionId: string,
  ): Promise<string | undefined> {
    try {
      const entry = await deps.ledger?.lookup(identity);
      if (entry && (!deps.taskExists || (await deps.taskExists(entry))))
        return entry.via === "sessions-step"
          ? "Already imported as a task through the onboarding Sessions step."
          : "Already imported as a task by an earlier import.";
      if (importSource === "claude-code" && converted.sourceCwd && deps.sessionsStepTask) {
        if (await deps.sessionsStepTask(converted.sourceCwd, sourceSessionId))
          return "Already imported as a task through the onboarding Sessions step.";
      }
    } catch (error) {
      logger.warn(undefined, "The conversation import ledger lookup failed; this owner's memory is used.", error);
    }
    return undefined;
  }
  return { importedIdentities, recordImport, priorImport };
}

/**
 * Stages the current ZCode database: one preview row per top-level session (newest first, at
 * most `room`), all from one private copy read. Returns how many sessions did not fit.
 */
export async function stageZcodeDatabaseRows(params: {
  path: string;
  room: number;
  read?: typeof readZcodeSessionDatabase;
  now: () => number;
  addConverted: AddConverted;
  files: ClaudeCodeSessionPreviewFile[];
}): Promise<number> {
  const { path, room, now, addConverted, files } = params;
  if (room <= 0) return 0;
  let read: ZcodeDatabaseRead;
  try {
    read = await (params.read ?? readZcodeSessionDatabase)(path, { maxSessions: room });
  } catch (error) {
    files.push({
      path,
      fileName: basename(path),
      sizeBytes: 0,
      sourceByteIdentical: true,
      bundleCount: 0,
      warnings: [],
      refusal: error instanceof Error ? error.message.slice(0, 500) : "The ZCode database could not be read.",
    });
    return 0;
  }
  const notes = [
    ...(read.skippedChildSessions > 0
      ? [`Subagent and fork sessions not imported: ${read.skippedChildSessions}.`]
      : []),
    ...(read.skippedDeletedSessions > 0
      ? [`Deleted sessions not imported: ${read.skippedDeletedSessions}.`]
      : []),
  ];
  if (read.sessions.length === 0) {
    files.push({
      path,
      fileName: basename(path),
      sizeBytes: read.sizeBytes,
      sourceByteIdentical: read.sourceByteIdentical,
      bundleCount: 0,
      warnings: notes,
      refusal: "The ZCode database has no sessions to import.",
    });
    return read.moreSessions;
  }
  for (const [index, rows] of read.sessions.entries()) {
    const row = {
      path: `${path}#${rows.session.id}`,
      fileName: `${basename(path)}#${rows.session.id}`.slice(0, 512),
      sizeBytes: rows.messages.reduce((total, message) => total + message.data.length, 0) +
        rows.parts.reduce((total, part) => total + part.data.length, 0),
      sourceByteIdentical: read.sourceByteIdentical,
    };
    const extra = index === 0 ? notes : [];
    if (!read.sourceByteIdentical) {
      files.push({
        ...row,
        bundleCount: 0,
        warnings: extra.slice(),
        refusal: "The ZCode database changed while it was being read; nothing was staged from it.",
      });
      continue;
    }
    let converted: ConvertedConversation;
    try {
      converted = convertZcodeDatabaseSessionStrict(rows, new Date(now()));
    } catch (error) {
      files.push({
        ...row,
        bundleCount: 0,
        warnings: extra.slice(),
        refusal: error instanceof Error ? error.message.slice(0, 500) : "The session is unsupported.",
      });
      continue;
    }
    await addConverted(converted, conversationImportIdentity("zcode-db", converted.sessionId), row, extra);
  }
  return read.moreSessions;
}
