/**
 * Conversation import wizard owner (specs/conversation-import-wizard.md, row 1623 third
 * slice), mirroring `createClaudeDataExportImport`: discovery and staging are read-only
 * review state, and every durable task is created by the existing `importTaskBundle`
 * owner. Nothing imports without an explicit apply of a staged preview token.
 */
import { randomUUID } from "node:crypto";
import { basename, isAbsolute } from "node:path";
import { CLAUDE_CODE_IMPORT_MAX_FILES } from "@orvlet/shared/claude-code-session-import";
import { conversationImportIdentity } from "@orvlet/shared/conversation-import-sources";
import {
  createImportDedupe,
  defaultZcodeSourceRoots,
  discoverSourceFiles,
  stageZcodeDatabaseRows,
  type AddConverted,
} from "./conversationImportWizardParts.js";
import type {
  ConversationImportLedger,
  ConversationImportLedgerEntry,
} from "./conversationImportLedger.js";
import type { readZcodeSessionDatabase } from "./zcodeSessionDatabase.js";
import {
  CLAUDE_CODE_IMPORT_MAX_PREVIEWS,
  CLAUDE_CODE_IMPORT_PREVIEW_TTL_MS,
  claudeCodeSessionApplySchema,
  claudeCodeSessionDiscoverSchema,
  claudeCodeSessionDiscoverySchema,
  claudeCodeSessionPreviewSchema,
  claudeCodeSessionStageSchema,
  claudeCodeSessionTokenSchema,
  type ClaudeCodeSessionApplyResult,
  type ClaudeCodeSessionDiscovery,
  type ClaudeCodeSessionPreview,
  type ClaudeCodeSessionPreviewFile,
} from "@orvlet/shared/claude-code-session-import-wizard";
import type { TaskBundle } from "@orvlet/shared/task-bundle";
import type { IOrvletTaskService } from "#src/session/orvletTaskService.js";
import type { ConversationImportSource } from "@orvlet/shared/conversation-import-sources";
import {
  discoverClaudeCodeSessions,
  stageClaudeCodeSessionFiles,
  ZCODE_SESSION_DATABASE_FILE_NAME,
} from "./claudeCodeSessionDiscovery.js";

interface StagedPreview {
  workspaceKey: string;
  workspaceLease: object;
  preview: ClaudeCodeSessionPreview;
  bundles: Map<string, TaskBundle>;
  fileNames: Map<string, string>;
  /** Dedupe key -> the source session's import identity (`<source>:<sessionId>`). */
  identities: Map<string, string>;
  succeeded: Map<string, string>;
  flight?: { selection: string; promise: Promise<ClaudeCodeSessionApplyResult> };
}

const workspaceKey = (target: { workspacePath: string; workspaceIdentity?: string }) => {
  if (
    !isAbsolute(target.workspacePath) ||
    (target.workspaceIdentity?.trim() && target.workspaceIdentity.trim() !== target.workspacePath)
  )
    throw new Error(
      "Choose an open local project for this import; remote workspaces are unsupported.",
    );
  return target.workspaceIdentity?.trim() || target.workspacePath;
};

/** Review state only; every durable task is created by the existing task service owner. */
export function createClaudeCodeSessionImportWizard(deps: {
  importBundle: (
    params: Parameters<IOrvletTaskService["importTaskBundle"]>[0],
    onCreated: (taskId: string) => void,
  ) => ReturnType<IOrvletTaskService["importTaskBundle"]>;
  admission: (target: { workspacePath: string; workspaceIdentity?: string }) => Promise<object>;
  /** Host-chosen discovery roots (adapter-injected in tests); never renderer-supplied. */
  roots?: readonly string[];
  /** Host-chosen Codex and legacy ZCode roots (adapter-injected in tests). */
  sourceRoots?: Partial<Record<Exclude<ConversationImportSource, "claude-code">, readonly string[]>>;
  discover?: typeof discoverClaudeCodeSessions;
  stage?: typeof stageClaudeCodeSessionFiles;
  readZcodeDatabase?: typeof readZcodeSessionDatabase;
  /**
   * The durable record shared with the onboarding Sessions step: one source session, one task,
   * across import paths and Host restarts. Absent (tests), dedupe is this owner's memory only.
   */
  ledger?: ConversationImportLedger;
  /** Whether a recorded task still exists (a deleted task's session may be imported again). */
  taskExists?: (entry: ConversationImportLedgerEntry) => Promise<boolean>;
  /**
   * A task the onboarding Sessions step created for this Claude Code session before the ledger
   * existed (its deterministic task id under the session's working directory).
   */
  sessionsStepTask?: (cwd: string, sessionId: string) => Promise<string | undefined>;
  now?: () => number;
}) {
  const previews = new Map<string, StagedPreview>();
  /** Dedupe keys applied during this owner's lifetime; re-staging one yields zero new bundles. */
  const importedKeys = new Set<string>();
  const zcodeDatabaseRoots = () =>
    (deps.sourceRoots?.zcode ?? defaultZcodeSourceRoots()).filter(
      (root) => basename(root) === ZCODE_SESSION_DATABASE_FILE_NAME,
    );
  const now = deps.now ?? Date.now;
  const { importedIdentities, recordImport, priorImport } = createImportDedupe({ ...deps, now });
  let disposed = false;
  let busy = false;
  function prune() {
    for (const [token, entry] of previews)
      if (!entry.flight && entry.preview.expiresAt <= now()) previews.delete(token);
  }
  const timer = setInterval(prune, 60_000);
  timer.unref();
  function current(raw: unknown) {
    const request = claudeCodeSessionTokenSchema.parse(raw);
    const key = workspaceKey(request);
    prune();
    const entry = previews.get(request.token);
    if (disposed || !entry || entry.workspaceKey !== key || entry.preview.expiresAt <= now())
      throw new Error(
        "This import preview expired or belongs to another workspace. Stage the sessions again.",
      );
    return { request, entry };
  }
  async function admit(target: { workspacePath: string; workspaceIdentity?: string }) {
    if (disposed) throw new Error("The import owner is unavailable.");
    const lease = await deps.admission(target);
    if (disposed) throw new Error("The import owner is unavailable.");
    return lease;
  }
  return {
    async discover(raw: unknown): Promise<ClaudeCodeSessionDiscovery> {
      const request = claudeCodeSessionDiscoverSchema.parse(raw);
      workspaceKey(request);
      await admit(request);
      const importSource = request.source ?? "claude-code";
      const found = await discoverSourceFiles(importSource, deps);
      return claudeCodeSessionDiscoverySchema.parse({
        ...(request.source ? { source: importSource } : {}),
        ...(found.unsupportedFiles > 0 ? { unsupportedFiles: found.unsupportedFiles } : {}),
        sessions: found.sessions.map((session) => ({
          path: session.path,
          fileName: session.fileName,
          relativePath: session.relativePath,
          ...(session.projectSlug ? { projectSlug: session.projectSlug } : {}),
          sizeBytes: session.sizeBytes,
          mtimeMs: session.mtimeMs,
        })),
        missingRoots: found.missingRoots,
      });
    },
    async stage(raw: unknown): Promise<ClaudeCodeSessionPreview> {
      const request = claudeCodeSessionStageSchema.parse(raw);
      const key = workspaceKey(request);
      if (busy) throw new Error("Another conversation import operation is in progress.");
      busy = true;
      try {
        const workspaceLease = await admit(request);
        const stageFile = deps.stage ?? stageClaudeCodeSessionFiles;
        const importSource = request.source ?? "claude-code";
        const seen = new Set(importedKeys);
        const seenIdentities = new Set(importedIdentities);
        const files: ClaudeCodeSessionPreviewFile[] = [];
        const bundles = new Map<string, TaskBundle>();
        const fileNames = new Map<string, string>();
        const identities = new Map<string, string>();
        let moreSessions = 0;
        // One converted session becomes one preview row, unless this owner, the ledger or the
        // onboarding Sessions step already imported that source session (or this preview has it).
        const addConverted: AddConverted = async (
          converted,
          identity,
          row,
          extraWarnings = [],
          sourceSessionId = converted.sessionId,
        ) => {
          const base = { ...row, warnings: [...converted.warnings, ...extraWarnings].slice(0, 16) };
          const reason = seenIdentities.has(identity)
            ? importedIdentities.has(identity)
              ? "Already imported by an earlier import in this session."
              : "The same session is in another file of this preview; only the first is staged."
            : await priorImport(identity, importSource, converted, sourceSessionId);
          if (seen.has(converted.dedupeKey) || reason) {
            files.push({ ...base, bundleCount: 0, skipped: true, ...(reason ? { skippedReason: reason } : {}) });
            return;
          }
          seen.add(converted.dedupeKey);
          seenIdentities.add(identity);
          bundles.set(converted.dedupeKey, converted.bundle);
          fileNames.set(converted.dedupeKey, row.fileName);
          identities.set(converted.dedupeKey, identity);
          files.push({
            ...base,
            bundleCount: 1,
            dedupeKey: converted.dedupeKey,
            title: converted.bundle.title,
            entries: converted.bundle.entries.length,
            redactions: converted.bundle.redaction.count,
          });
        };
        for (const [index, path] of request.paths.entries()) {
          if (importSource === "zcode" && zcodeDatabaseRoots().includes(path)) {
            const room = CLAUDE_CODE_IMPORT_MAX_FILES - files.length - (request.paths.length - index - 1);
            moreSessions += await stageZcodeDatabaseRows({
              path,
              room: Math.max(0, room),
              ...(deps.readZcodeDatabase ? { read: deps.readZcodeDatabase } : {}),
              now,
              addConverted,
              files,
            });
            continue;
          }
          const staged = await stageFile([path], {
            alreadyImportedKeys: seen,
            now: new Date(now()),
            ...(request.source ? { importSource: request.source } : {}),
          });
          const info = staged.files[0];
          const converted = staged.plan.toImport[0];
          const refusal = staged.plan.refused[0]?.error;
          const row = {
            path,
            fileName: info?.fileName ?? path,
            sizeBytes: info?.sizeBytes ?? 0,
            sourceByteIdentical: info?.sourceByteIdentical ?? false,
          };
          if (converted) {
            // A Claude Code session is identified by its file name, as the onboarding Sessions
            // step identifies it (`~/.claude/projects/<slug>/<sessionId>.jsonl`).
            const sourceSessionId =
              importSource === "claude-code" && /\.jsonl$/iu.test(basename(path))
                ? basename(path).replace(/\.jsonl$/iu, "")
                : converted.sessionId;
            await addConverted(
              converted,
              conversationImportIdentity(importSource, sourceSessionId),
              row,
              [],
              sourceSessionId,
            );
            continue;
          }
          files.push({
            ...row,
            bundleCount: 0,
            warnings: [],
            ...(refusal ? { refusal } : {}),
            ...(staged.plan.skippedKeys.length > 0 ? { skipped: true } : {}),
          });
        }
        if ((await deps.admission(request)) !== workspaceLease || disposed)
          throw new Error("The project owner changed during staging. Stage the sessions again.");
        const preview = claudeCodeSessionPreviewSchema.parse({
          token: randomUUID(),
          ...(request.source ? { source: request.source } : {}),
          expiresAt: now() + CLAUDE_CODE_IMPORT_PREVIEW_TTL_MS,
          files,
          bundlesReady: bundles.size,
          ...(moreSessions > 0 ? { moreSessions } : {}),
        });
        prune();
        for (const [token, entry] of previews) {
          if (previews.size < CLAUDE_CODE_IMPORT_MAX_PREVIEWS) break;
          if (!entry.flight) previews.delete(token);
        }
        if (previews.size >= CLAUDE_CODE_IMPORT_MAX_PREVIEWS)
          throw new Error("Finish the active import preview before staging more sessions.");
        previews.set(preview.token, {
          workspaceKey: key,
          workspaceLease,
          preview,
          bundles,
          fileNames,
          identities,
          succeeded: new Map(),
        });
        return structuredClone(preview);
      } finally {
        busy = false;
      }
    },
    apply(raw: unknown): Promise<ClaudeCodeSessionApplyResult> {
      const request = claudeCodeSessionApplySchema.parse(raw);
      const { entry } = current({
        workspacePath: request.workspacePath,
        workspaceIdentity: request.workspaceIdentity,
        token: request.token,
      });
      const selected = [...new Set(request.dedupeKeys)];
      if (selected.some((dedupeKey) => !entry.bundles.has(dedupeKey)))
        throw new Error("The selection includes a session that is not staged for import.");
      const selection = JSON.stringify([...selected].sort());
      if (entry.flight) {
        if (entry.flight.selection !== selection)
          throw new Error("Another selection is already importing.");
        return entry.flight.promise;
      }
      const promise = Promise.resolve()
        .then(async () => {
          const results: ClaudeCodeSessionApplyResult["results"] = [];
          for (const dedupeKey of selected) {
            const existing = entry.succeeded.get(dedupeKey);
            if (existing) {
              results.push({ dedupeKey, taskId: existing });
              continue;
            }
            if (disposed || previews.get(request.token) !== entry) {
              results.push({
                dedupeKey,
                error: "The import owner closed. Already created tasks remain saved.",
              });
              continue;
            }
            const identity = entry.identities.get(dedupeKey);
            if (identity && deps.ledger) {
              // Another path (the Sessions step, another window) may have imported it since staging.
              const recorded = await deps.ledger.lookup(identity).catch(() => undefined);
              if (recorded && (!deps.taskExists || (await deps.taskExists(recorded).catch(() => true)))) {
                results.push({
                  dedupeKey,
                  error: "Already imported as a task since this preview was made; no second task was created.",
                });
                continue;
              }
            }
            try {
              if (
                (await deps.admission(request)) !== entry.workspaceLease ||
                disposed ||
                previews.get(request.token) !== entry
              )
                throw new Error("The project owner is no longer available.");
              const meta = await deps.importBundle(
                {
                  workspacePath: request.workspacePath,
                  ...(request.workspaceIdentity
                    ? { workspaceIdentity: request.workspaceIdentity }
                    : {}),
                  ...(request.model ? { model: request.model } : {}),
                  bundle: entry.bundles.get(dedupeKey)!,
                  fileName: entry.fileNames.get(dedupeKey) ?? "claude-code-session.jsonl",
                },
                (taskId) => {
                  entry.succeeded.set(dedupeKey, taskId);
                  importedKeys.add(dedupeKey);
                },
              );
              // Record immediately after durable creation, before any later import.
              entry.succeeded.set(dedupeKey, meta.taskId);
              importedKeys.add(dedupeKey);
              if (identity) await recordImport(identity, meta.taskId, request);
              results.push({ dedupeKey, taskId: meta.taskId });
            } catch {
              const created = entry.succeeded.get(dedupeKey);
              if (created && identity) await recordImport(identity, created, request);
              results.push(
                created
                  ? { dedupeKey, taskId: created }
                  : {
                      dedupeKey,
                      error:
                        "This task could not be created. Retry it; completed imports will not be duplicated.",
                    },
              );
            }
          }
          return { results };
        })
        .finally(() => {
          entry.flight = undefined;
        });
      entry.flight = { selection, promise };
      return promise;
    },
    release(raw: unknown): void {
      const { request, entry } = current(raw);
      if (entry.flight) throw new Error("An active import cannot be released.");
      previews.delete(request.token);
    },
    dispose() {
      disposed = true;
      clearInterval(timer);
      previews.clear();
    },
  };
}
