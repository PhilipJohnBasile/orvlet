/**
 * Welcome wizard contract (specs/onboarding.md, "Welcome wizard"): first-run agent readiness,
 * project discovery from Claude Code, Codex and Pi histories, and a bounded conversation import.
 * Zod schemas and pure helpers only. The Host owns every filesystem read and the import; the
 * renderer selects discovered project paths and never supplies session contents.
 */
import { z } from "zod";
import { summarizeFileChanges, type TaskBundle } from "./task-bundle.js";

/** The three agents whose histories the welcome wizard can discover and import. */
export const WELCOME_WIZARD_SOURCES = ["claude-code", "codex", "pi"] as const;
export type WelcomeWizardSource = (typeof WELCOME_WIZARD_SOURCES)[number];

export const WELCOME_WIZARD_SOURCE_LABELS: Record<WelcomeWizardSource, string> = {
  "claude-code": "Claude Code",
  codex: "Codex",
  pi: "Pi",
};

/** A project is selected by default when one of its source sessions changed within 30 days. */
export const WELCOME_WIZARD_ACTIVE_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;

/** Hard cap: one imported conversation carries at most 200 user/assistant messages. */
export const WELCOME_WIZARD_MAX_MESSAGES_PER_CONVERSATION = 200;

/** Bounds for one import request. The newest sessions of each selected project are imported. */
export const WELCOME_WIZARD_MAX_SESSIONS_PER_PROJECT = 200;
/**
 * Hard whole-import bound across all selected projects. Without it, 50 projects × 200 sessions
 * could start 10,000 imports from one click; the oldest sessions beyond this budget stay
 * unimported and are reported as truncated.
 */
export const WELCOME_WIZARD_MAX_TOTAL_SESSIONS = 200;
export const WELCOME_WIZARD_MAX_PROJECTS = 50;

const path = z
  .string()
  .min(1)
  .max(4_096)
  .refine((value) => !value.includes("\0"));

export const welcomeProjectSourceSchema = z
  .object({
    source: z.enum(WELCOME_WIZARD_SOURCES),
    sessionCount: z.number().int().nonnegative(),
  })
  .strict();

export const welcomeProjectSchema = z
  .object({
    workspacePath: path,
    name: z.string().min(1).max(500),
    isGitRepository: z.boolean(),
    lastActivityMs: z.number().nonnegative(),
    /** True when the newest session file changed within the 30-day window. */
    defaultSelected: z.boolean(),
    sessionCount: z.number().int().nonnegative(),
    sources: z.array(welcomeProjectSourceSchema).max(WELCOME_WIZARD_SOURCES.length),
  })
  .strict();

export const welcomeProjectDiscoverySchema = z
  .object({
    projects: z.array(welcomeProjectSchema).max(5_000),
    missingRoots: z.array(path).max(16),
    /** Session files discovered under the three roots before the project head read. */
    scannedSessions: z.number().int().nonnegative(),
    /** Sessions beyond the per-source head-read bound; they were not examined. */
    unexaminedSessions: z.number().int().nonnegative(),
    /**
     * Examined sessions whose recorded working directory could not be read (or no longer
     * exists); they are not listed under a project and are never imported.
     */
    unassignedSessions: z.number().int().nonnegative(),
  })
  .strict();

export const welcomeImportRequestSchema = z
  .object({
    workspacePaths: z.array(path).min(1).max(WELCOME_WIZARD_MAX_PROJECTS),
    /**
     * Renderer-generated id for this one import. `cancelWelcomeProjectImport` aborts the run
     * between sessions; without an id the run is still bounded but cannot be cancelled.
     */
    importId: z
      .string()
      .min(1)
      .max(128)
      .regex(/^[A-Za-z0-9_-]+$/u)
      .optional(),
  })
  .strict();

export const welcomeImportRowSchema = z
  .object({
    source: z.enum(WELCOME_WIZARD_SOURCES),
    path,
    taskId: z.string().min(1).max(500),
    title: z.string().max(500),
    /** Imported user and assistant messages, never more than the 200-message cap. */
    messageCount: z.number().int().nonnegative().max(WELCOME_WIZARD_MAX_MESSAGES_PER_CONVERSATION),
    /** All imported entries, including inert tool entries. */
    entryCount: z.number().int().nonnegative(),
    /** True when the source conversation was longer than the 200-message cap. */
    truncated: z.boolean(),
  })
  .strict();

export const welcomeImportSkipSchema = z
  .object({
    source: z.enum(WELCOME_WIZARD_SOURCES),
    path,
    reason: z.string().min(1).max(500),
  })
  .strict();

export const welcomeImportRefusalSchema = z
  .object({
    source: z.enum(WELCOME_WIZARD_SOURCES),
    path,
    error: z.string().min(1).max(500),
  })
  .strict();

export const welcomeImportProjectResultSchema = z
  .object({
    workspacePath: path,
    imported: z.array(welcomeImportRowSchema).max(WELCOME_WIZARD_MAX_SESSIONS_PER_PROJECT),
    skipped: z.array(welcomeImportSkipSchema).max(WELCOME_WIZARD_MAX_SESSIONS_PER_PROJECT),
    refused: z.array(welcomeImportRefusalSchema).max(WELCOME_WIZARD_MAX_SESSIONS_PER_PROJECT),
    /** Newest sessions that did not fit the per-project bound. */
    truncatedSessions: z.number().int().nonnegative(),
  })
  .strict();

export const welcomeImportResultSchema = z
  .object({
    projects: z.array(welcomeImportProjectResultSchema).max(WELCOME_WIZARD_MAX_PROJECTS),
    /** A requested project that discovery no longer lists (for example a deleted folder). */
    unavailableProjects: z.array(path).max(WELCOME_WIZARD_MAX_PROJECTS),
    importedCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative(),
    refusedCount: z.number().int().nonnegative(),
    messageCount: z.number().int().nonnegative(),
    /** True when a cancel request stopped the run before every selected session was reached. */
    canceled: z.boolean().optional(),
  })
  .strict();

export type WelcomeProjectDiscovery = z.infer<typeof welcomeProjectDiscoverySchema>;
export type WelcomeProject = z.infer<typeof welcomeProjectSchema>;
export type WelcomeImportRequest = z.infer<typeof welcomeImportRequestSchema>;
export type WelcomeImportResult = z.infer<typeof welcomeImportResultSchema>;
export type WelcomeImportRow = z.infer<typeof welcomeImportRowSchema>;

/** True when a project's newest source session is inside the 30-day default-selection window. */
export function welcomeProjectIsActive(
  lastActivityMs: number,
  nowMs: number = Date.now(),
): boolean {
  return lastActivityMs >= nowMs - WELCOME_WIZARD_ACTIVE_WINDOW_MS;
}

export interface CappedWelcomeBundle {
  bundle: TaskBundle;
  messageCount: number;
  entryCount: number;
  /** True when the source conversation had more user/assistant messages than the cap. */
  truncated: boolean;
}

/**
 * Bounds one conversation before import. User and assistant messages count toward the cap;
 * inert tool entries before the 200th message travel with it. Everything after the cap is
 * dropped and reported, so a conversation can never import more than 200 messages.
 */
export function capWelcomeBundleMessages(
  bundle: TaskBundle,
  maxMessages: number = WELCOME_WIZARD_MAX_MESSAGES_PER_CONVERSATION,
): CappedWelcomeBundle {
  const limit = Math.max(0, Math.floor(maxMessages));
  const entries: TaskBundle["entries"] = [];
  let messageCount = 0;
  let truncated = false;
  for (const entry of bundle.entries) {
    if (entry.kind === "user" || entry.kind === "assistant") {
      if (messageCount >= limit) {
        truncated = true;
        break;
      }
      messageCount += 1;
    }
    entries.push(entry);
  }
  if (!truncated) {
    return { bundle, messageCount, entryCount: entries.length, truncated: false };
  }
  return {
    bundle: { ...bundle, entries, fileChanges: summarizeFileChanges(entries) },
    messageCount,
    entryCount: entries.length,
    truncated: true,
  };
}
