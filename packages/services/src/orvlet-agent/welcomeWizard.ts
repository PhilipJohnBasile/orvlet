/**
 * Welcome wizard Host owner (specs/onboarding.md, "Welcome wizard", row 3197): read-only project
 * discovery from the Claude Code, Codex and Pi histories, then a bounded import through the
 * existing conversation-import staging planner and the existing task-bundle import owner.
 *
 * Discovery is stat-only for the session list; it reads only the first 64 KiB of a bounded
 * number of session files to recover the recorded working directory. It never writes, never
 * parses a whole conversation, and never changes a source file.
 */
import { constants } from "node:fs";
import { open, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { ConversationImportSource } from "@orvlet/shared/conversation-import-sources";
import { conversationImportIdentity } from "@orvlet/shared/conversation-import-sources";
import {
  WELCOME_WIZARD_MAX_SESSIONS_PER_PROJECT,
  WELCOME_WIZARD_MAX_TOTAL_SESSIONS,
  WELCOME_WIZARD_SOURCES,
  capWelcomeBundleMessages,
  welcomeImportRequestSchema,
  welcomeImportResultSchema,
  welcomeProjectDiscoverySchema,
  welcomeProjectIsActive,
  type WelcomeImportResult,
  type WelcomeProject,
  type WelcomeProjectDiscovery,
  type WelcomeWizardSource,
} from "@orvlet/shared/welcome-wizard";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { ConversationImportLedger } from "./conversationImportLedger.js";
import { stageClaudeCodeSessionFiles } from "./claudeCodeSessionDiscovery.js";
import { discoverSourceFiles } from "./conversationImportWizardParts.js";

const logger = createServiceLogger("welcomeWizard");

/**
 * Discovery reads only this much of a session file. All three formats record `cwd` in their
 * first few lines (Pi and Codex in the first record, Claude Code in the first user message);
 * a file whose head does not include it is counted as unassigned rather than read whole.
 */
const WELCOME_HEAD_BYTES = 64 * 1024;
/**
 * Newest sessions per source whose head is read; older sessions stay unassigned (never imported
 * blindly). A per-source bound keeps each of Claude Code, Codex and Pi represented even when
 * another source has far more sessions.
 */
const WELCOME_MAX_PROJECT_HEAD_READS_PER_SOURCE = 1_000;
/** Parallel head reads keep discovery prompt without opening hundreds of files at once. */
const WELCOME_HEAD_READ_BATCH = 16;
/** How far up from a project folder the git marker is looked for (worktrees use a `.git` file). */
const WELCOME_GIT_WALK_LEVELS = 6;

export interface WelcomeSessionRef {
  source: WelcomeWizardSource;
  path: string;
  fileName: string;
  sizeBytes: number;
  mtimeMs: number;
}

interface WelcomeProjectEntry extends WelcomeProject {
  sessions: WelcomeSessionRef[];
}

export interface WelcomeWizardDeps {
  /** Host-chosen roots; tests inject synthetic ones. The renderer never supplies roots. */
  roots?: Partial<Record<WelcomeWizardSource, readonly string[]>>;
  now?: () => number;
  /** The existing task-bundle import owner; the welcome wizard adds no persistence path. */
  importBundle: (params: {
    workspacePath: string;
    bundle: unknown;
    fileName: string;
  }) => Promise<{ taskId: string }>;
  /** The same durable ledger the conversation import wizard and Sessions step use. */
  ledger?: ConversationImportLedger;
  /** Whether a ledger-recorded task still exists (a deleted task's session may import again). */
  taskExists?: (entry: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  }) => Promise<boolean>;
}

type RecordValue = Record<string, unknown>;
const record = (value: unknown): RecordValue | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as RecordValue)
    : undefined;
const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() !== "" ? value : undefined;

async function readSessionHead(path: string): Promise<string> {
  const handle = await open(path, constants.O_RDONLY);
  try {
    const buffer = Buffer.alloc(WELCOME_HEAD_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, WELCOME_HEAD_BYTES, 0);
    const head = buffer.subarray(0, bytesRead).toString("utf8");
    // A truncated final line is not parsed: cwd is not inferred from a partial record.
    const finalBreak = head.lastIndexOf("\n");
    return finalBreak === -1 ? "" : head.slice(0, finalBreak);
  } finally {
    await handle.close();
  }
}

/** The recorded working directory of one source session, read from its bounded head only. */
export async function readWelcomeSessionCwd(
  path: string,
  source: WelcomeWizardSource,
): Promise<string | undefined> {
  let head: string;
  try {
    head = await readSessionHead(path);
  } catch {
    return undefined;
  }
  for (const line of head.split("\n")) {
    if (!line.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line) as unknown;
    } catch {
      // A foreign line does not stop discovery; the importer refuses whole files later.
      continue;
    }
    const row = record(parsed);
    if (!row) continue;
    const payload = record(row.payload);
    const candidate = source === "codex" ? (text(payload?.cwd) ?? text(row.cwd)) : text(row.cwd);
    if (candidate) return candidate;
  }
  return undefined;
}

async function existingDirectory(path: string): Promise<boolean> {
  if (!isAbsolute(path)) return false;
  const info = await stat(path).catch(() => undefined);
  return Boolean(info?.isDirectory());
}

/** Git repositories sort first; a worktree's `.git` file counts like a normal `.git` directory. */
export async function welcomePathIsGitRepository(path: string): Promise<boolean> {
  let current = path;
  for (let level = 0; level < WELCOME_GIT_WALK_LEVELS; level += 1) {
    if (await stat(join(current, ".git")).catch(() => undefined)) return true;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return false;
}

async function discoverProjectEntries(deps: WelcomeWizardDeps): Promise<{
  projects: WelcomeProjectEntry[];
  missingRoots: string[];
  scannedSessions: number;
  unexaminedSessions: number;
  unassignedSessions: number;
}> {
  const now = deps.now?.() ?? Date.now();
  const sessions: WelcomeSessionRef[] = [];
  const missingRoots = new Set<string>();
  for (const source of WELCOME_WIZARD_SOURCES) {
    const found = await discoverSourceFiles(source, {
      ...(deps.roots?.["claude-code"] && source === "claude-code"
        ? { roots: deps.roots["claude-code"] }
        : {}),
      sourceRoots: {
        ...(deps.roots?.codex && source === "codex" ? { codex: deps.roots.codex } : {}),
        ...(deps.roots?.pi && source === "pi" ? { pi: deps.roots.pi } : {}),
      },
    });
    for (const missing of found.missingRoots) missingRoots.add(missing);
    for (const session of found.sessions) {
      sessions.push({
        source,
        path: session.path,
        fileName: session.fileName,
        sizeBytes: session.sizeBytes,
        mtimeMs: session.mtimeMs,
      });
    }
  }
  const groups = new Map<string, WelcomeProjectEntry>();
  let unexamined = 0;
  let unassigned = 0;
  for (const source of WELCOME_WIZARD_SOURCES) {
    const newest = sessions
      .filter((session) => session.source === source)
      .sort((left, right) => right.mtimeMs - left.mtimeMs);
    const readable = newest.slice(0, WELCOME_MAX_PROJECT_HEAD_READS_PER_SOURCE);
    unexamined += newest.length - readable.length;
    for (let index = 0; index < readable.length; index += WELCOME_HEAD_READ_BATCH) {
      const batch = readable.slice(index, index + WELCOME_HEAD_READ_BATCH);
      const resolved = await Promise.all(
        batch.map(async (session) => ({
          session,
          cwd: await readWelcomeSessionCwd(session.path, session.source),
        })),
      );
      for (const { session, cwd } of resolved) {
        if (!cwd || !(await existingDirectory(cwd))) {
          unassigned += 1;
          continue;
        }
        const existing = groups.get(cwd);
        if (existing) {
          existing.sessions.push(session);
          existing.lastActivityMs = Math.max(existing.lastActivityMs, session.mtimeMs);
          existing.sessionCount += 1;
        } else {
          groups.set(cwd, {
            workspacePath: cwd,
            name: basename(cwd) || cwd,
            isGitRepository: false,
            lastActivityMs: session.mtimeMs,
            defaultSelected: false,
            sessionCount: 1,
            sources: [],
            sessions: [session],
          });
        }
      }
    }
  }
  const projects = [...groups.values()];
  await Promise.all(
    projects.map(async (project) => {
      project.isGitRepository = await welcomePathIsGitRepository(project.workspacePath);
      project.defaultSelected = welcomeProjectIsActive(project.lastActivityMs, now);
      for (const source of WELCOME_WIZARD_SOURCES) {
        const count = project.sessions.filter((session) => session.source === source).length;
        if (count > 0) project.sources.push({ source, sessionCount: count });
      }
    }),
  );
  projects.sort(
    (left, right) =>
      Number(right.isGitRepository) - Number(left.isGitRepository) ||
      right.lastActivityMs - left.lastActivityMs ||
      left.name.localeCompare(right.name),
  );
  return {
    projects,
    missingRoots: [...missingRoots],
    scannedSessions: sessions.length,
    unexaminedSessions: unexamined,
    unassignedSessions: unassigned,
  };
}

/** Read-only discovery for the welcome wizard's project step. */
export async function discoverWelcomeProjects(
  deps: WelcomeWizardDeps,
): Promise<WelcomeProjectDiscovery> {
  const found = await discoverProjectEntries(deps);
  return welcomeProjectDiscoverySchema.parse({
    projects: found.projects.map(({ sessions: _sessions, ...project }) => project),
    missingRoots: found.missingRoots,
    scannedSessions: found.scannedSessions,
    unexaminedSessions: found.unexaminedSessions,
    unassignedSessions: found.unassignedSessions,
  });
}

const sourceSessionId = (session: WelcomeSessionRef, convertedId: string): string =>
  session.source === "claude-code" ? session.fileName.replace(/\.jsonl$/iu, "") : convertedId;

interface WelcomeImportRun {
  canceled: boolean;
}

export interface WelcomeWizardOwner {
  discover(): Promise<WelcomeProjectDiscovery>;
  importProjects(raw: unknown): Promise<WelcomeImportResult>;
  /** Stops an in-flight import between sessions; already imported tasks stay imported. */
  cancelImport(importId: string): Promise<void>;
}

/**
 * One welcome-wizard owner. Import uses the existing conversation-import staging planner (whole
 * file refusals, byte-identity check, dedupe keys) and the existing task-bundle import owner.
 * Two imports of the same source session create one task through the shared ledger.
 */
export function createWelcomeWizard(deps: WelcomeWizardDeps): WelcomeWizardOwner {
  const importedKeys = new Set<string>();
  const importedIdentities = new Set<string>();
  const activeImports = new Map<string, WelcomeImportRun>();
  const now = () => deps.now?.() ?? Date.now();

  async function importProject(
    project: WelcomeProjectEntry,
    run: WelcomeImportRun | undefined,
    budget: { remaining: number },
  ): Promise<WelcomeImportResult["projects"][number]> {
    const newest = [...project.sessions].sort((left, right) => right.mtimeMs - left.mtimeMs);
    // The per-project bound keeps one huge project finite; the shared budget bounds the whole
    // click across every selected project.
    const perProject = newest.slice(0, WELCOME_WIZARD_MAX_SESSIONS_PER_PROJECT);
    const selected = perProject.slice(0, Math.max(0, budget.remaining));
    const result: WelcomeImportResult["projects"][number] = {
      workspacePath: project.workspacePath,
      imported: [],
      skipped: [],
      refused: [],
      truncatedSessions: newest.length - selected.length,
    };
    for (const session of selected) {
      if (run?.canceled) break;
      budget.remaining -= 1;
      const staged = await stageClaudeCodeSessionFiles([session.path], {
        alreadyImportedKeys: importedKeys,
        now: new Date(now()),
        importSource: session.source as ConversationImportSource,
      });
      const converted = staged.plan.toImport[0];
      if (!converted) {
        const refusal = staged.plan.refused[0]?.error;
        if (refusal) {
          result.refused.push({
            source: session.source,
            path: session.path,
            error: refusal.slice(0, 500),
          });
        } else {
          result.skipped.push({
            source: session.source,
            path: session.path,
            reason: "Already imported by an earlier import.",
          });
        }
        continue;
      }
      const sessionId = sourceSessionId(session, converted.sessionId);
      const identity = conversationImportIdentity(session.source, sessionId);
      if (importedIdentities.has(identity)) {
        importedKeys.add(converted.dedupeKey);
        result.skipped.push({
          source: session.source,
          path: session.path,
          reason: "The same session is imported once; another file carries it already.",
        });
        continue;
      }
      try {
        const recorded = await deps.ledger?.lookup(identity);
        if (recorded && (!deps.taskExists || (await deps.taskExists(recorded).catch(() => true)))) {
          importedKeys.add(converted.dedupeKey);
          result.skipped.push({
            source: session.source,
            path: session.path,
            reason:
              recorded.via === "sessions-step"
                ? "Already imported as a task through the onboarding Sessions step."
                : "Already imported as a task by an earlier import.",
          });
          continue;
        }
      } catch (error) {
        logger.warn(undefined, "The conversation import ledger lookup failed.", error);
      }
      const capped = capWelcomeBundleMessages(converted.bundle);
      try {
        const meta = await deps.importBundle({
          workspacePath: project.workspacePath,
          bundle: capped.bundle,
          fileName: session.fileName,
        });
        importedKeys.add(converted.dedupeKey);
        importedIdentities.add(identity);
        result.imported.push({
          source: session.source,
          path: session.path,
          taskId: meta.taskId,
          title: capped.bundle.title,
          messageCount: capped.messageCount,
          entryCount: capped.entryCount,
          truncated: capped.truncated,
        });
        await deps.ledger
          ?.record({
            identity,
            taskId: meta.taskId,
            workspacePath: project.workspacePath,
            via: "wizard",
            importedAt: now(),
          })
          .catch((error: unknown) =>
            logger.warn(
              undefined,
              "The conversation import ledger could not record an import.",
              error,
            ),
          );
      } catch (error) {
        result.refused.push({
          source: session.source,
          path: session.path,
          error: (error instanceof Error ? error.message : String(error)).slice(0, 500),
        });
      }
    }
    return result;
  }

  return {
    async discover() {
      return discoverWelcomeProjects(deps);
    },
    async importProjects(raw) {
      const request = welcomeImportRequestSchema.parse(raw);
      const run = request.importId ? { canceled: false } : undefined;
      if (request.importId && run) activeImports.set(request.importId, run);
      try {
        const found = await discoverProjectEntries(deps);
        const byPath = new Map(found.projects.map((project) => [project.workspacePath, project]));
        const result: WelcomeImportResult = {
          projects: [],
          unavailableProjects: [],
          importedCount: 0,
          skippedCount: 0,
          refusedCount: 0,
          messageCount: 0,
        };
        const budget = { remaining: WELCOME_WIZARD_MAX_TOTAL_SESSIONS };
        for (const workspacePath of [...new Set(request.workspacePaths)]) {
          if (run?.canceled) break;
          const project = byPath.get(workspacePath);
          if (!project) {
            result.unavailableProjects.push(workspacePath);
            continue;
          }
          const imported = await importProject(project, run, budget);
          result.projects.push(imported);
          result.importedCount += imported.imported.length;
          result.skippedCount += imported.skipped.length;
          result.refusedCount += imported.refused.length;
          result.messageCount += imported.imported.reduce(
            (total, row) => total + row.messageCount,
            0,
          );
        }
        if (run?.canceled) result.canceled = true;
        return welcomeImportResultSchema.parse(result);
      } finally {
        if (request.importId) activeImports.delete(request.importId);
      }
    },
    async cancelImport(importId) {
      const run = activeImports.get(importId);
      if (run) run.canceled = true;
    },
  };
}
