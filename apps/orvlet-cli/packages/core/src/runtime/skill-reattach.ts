// Loaded skill bodies after compaction (row 2209, specs/skill-reattach-after-compaction.md): a compaction
// summarizes the Skill tool results away, so the next model requests carry the bodies of the skills the
// session had loaded again. The attachment is turn-local and never stored in the transcript; the records
// themselves are kept with the session so a reopened session restores them.
import { z } from "zod";
import { ESTIMATED_TOKEN_CHAR_DIVISOR } from "@orvlet/shared";
import {
  SESSION_ENTRY_LOADED_SKILLS,
  type Logger,
  type SessionEntryInfo,
  type SessionId,
  type SkillMetadata,
} from "@orvlet/contracts";
import { systemReminderAttachmentEntry, type RuntimeAttachmentEntry, type RuntimeMessageEntry } from "../agent/message-history.js";

export const SKILL_REATTACH_SOURCE = "post_compact_skills";
/** Tokens of one skill body kept after compaction. */
export const SKILL_REATTACH_PER_SKILL_TOKENS = 5_000;
/** Tokens of all skill bodies kept after compaction; the most recently loaded skills come first. */
export const SKILL_REATTACH_TOTAL_TOKENS = 25_000;
/** Skills remembered per session; the oldest is forgotten first. */
export const SKILL_REATTACH_MAX_REMEMBERED = 50;

export interface LoadedSkillRecord {
  name: string;
  qualifiedName?: string;
  /** The skill file, named in the pointer when its body is truncated. */
  path?: string;
  /** The body as the Skill tool returned it to the model. */
  content: string;
}

interface SkillReattachState {
  loaded: Map<string, LoadedSkillRecord>;
  pending: boolean;
  writes: Promise<void>;
}

const states = new WeakMap<object, SkillReattachState>();

function stateOf(runtime: object): SkillReattachState {
  let state = states.get(runtime);
  if (!state) {
    state = { loaded: new Map(), pending: false, writes: Promise.resolve() };
    states.set(runtime, state);
  }
  return state;
}

/** The session store surface the records are kept in; absent keeps the in-memory behavior only. */
export interface LoadedSkillsPersistenceHost {
  sessionId: SessionId;
  sessionStore?: {
    saveSessionEntry?(input: SessionEntryInfo): Promise<void>;
    sessionEntries?(input: { sessionID: SessionId; type?: string }): Promise<SessionEntryInfo[]>;
  };
  logger?: Logger;
  shuttingDown?: boolean;
}

function persistenceHostOf(runtime: object): LoadedSkillsPersistenceHost | undefined {
  const candidate = runtime as Partial<LoadedSkillsPersistenceHost>;
  if (typeof candidate.sessionId !== "string" || !candidate.sessionStore?.saveSessionEntry) return undefined;
  return candidate as LoadedSkillsPersistenceHost;
}

const persistedLoadedSkillSchema = z
  .object({
    name: z.string().min(1),
    qualifiedName: z.string().optional(),
    path: z.string().optional(),
    content: z.string(),
  })
  .strict();

const persistedLoadedSkillsSchema = z
  .object({
    skills: z.array(persistedLoadedSkillSchema).max(SKILL_REATTACH_MAX_REMEMBERED),
    pending: z.boolean(),
  })
  .strict();

/**
 * Most characters of one body a restoration can use: the per-skill budget, plus enough that a body
 * over budget stays over budget (and so still gets its truncation pointer) after a restore.
 */
const PERSISTED_BODY_MAX_CHARS = (SKILL_REATTACH_PER_SKILL_TOKENS + 1) * ESTIMATED_TOKEN_CHAR_DIVISOR;

function schedulePersistLoadedSkills(runtime: object): void {
  const host = persistenceHostOf(runtime);
  if (!host?.sessionStore?.saveSessionEntry) return;
  const state = stateOf(runtime);
  const save = host.sessionStore.saveSessionEntry.bind(host.sessionStore);
  state.writes = state.writes
    .catch(() => undefined)
    .then(async () => {
      if (host.shuttingDown) return;
      const now = Date.now();
      await save({
        id: `${host.sessionId}:loaded_skills`,
        sessionID: host.sessionId,
        type: SESSION_ENTRY_LOADED_SKILLS,
        touchSession: false,
        time: { created: now, updated: now },
        data: {
          skills: [...state.loaded.values()].map((record) => ({
            name: record.name,
            ...(record.qualifiedName !== undefined ? { qualifiedName: record.qualifiedName } : {}),
            ...(record.path !== undefined ? { path: record.path } : {}),
            content: record.content.slice(0, PERSISTED_BODY_MAX_CHARS),
          })),
          pending: state.pending,
        },
      });
    })
    .catch((error: unknown) => {
      host.logger?.warn("Loaded skills could not be kept with the session", {
        error: error instanceof Error ? error.message : String(error),
        event: "skill_reattach.persist_failed",
        sessionId: host.sessionId,
      });
    });
}

/** Waits for the session-entry writes scheduled so far; for shutdown paths and tests. */
export function flushLoadedSkillWrites(runtime: object): Promise<void> {
  return states.get(runtime)?.writes ?? Promise.resolve();
}

/**
 * Restores the records kept with the session (on resume). In-memory records already loaded in this
 * process win; an invalid or unreadable entry restores nothing.
 */
export async function restoreLoadedSkills(runtime: LoadedSkillsPersistenceHost): Promise<void> {
  const state = stateOf(runtime);
  if (state.loaded.size > 0 || !runtime.sessionStore?.sessionEntries) return;
  let entries: SessionEntryInfo[];
  try {
    entries = await runtime.sessionStore.sessionEntries({
      sessionID: runtime.sessionId,
      type: SESSION_ENTRY_LOADED_SKILLS,
    });
  } catch (error) {
    runtime.logger?.warn("Loaded skills could not be restored with the session", {
      error: error instanceof Error ? error.message : String(error),
      event: "skill_reattach.restore_failed",
      sessionId: runtime.sessionId,
    });
    return;
  }
  const parsed = persistedLoadedSkillsSchema.safeParse(entries.at(-1)?.data);
  if (!parsed.success) return;
  for (const skill of parsed.data.skills) {
    state.loaded.set(skill.qualifiedName ?? skill.name, skill);
  }
  state.pending = parsed.data.pending && state.loaded.size > 0;
}

/** A skill was loaded; loading it again replaces the earlier body and makes it the most recent. */
export function recordLoadedSkill(runtime: object, skill: LoadedSkillRecord): void {
  const { loaded } = stateOf(runtime);
  const key = skill.qualifiedName ?? skill.name;
  loaded.delete(key);
  loaded.set(key, skill);
  while (loaded.size > SKILL_REATTACH_MAX_REMEMBERED) {
    const oldest = loaded.keys().next().value;
    if (oldest === undefined) break;
    loaded.delete(oldest);
  }
  schedulePersistLoadedSkills(runtime);
}

/** A compaction replaced the history: the next model request carries the loaded skills again. */
export function markSkillReattachPending(runtime: object): void {
  const state = states.get(runtime);
  if (state && state.loaded.size > 0) {
    state.pending = true;
    schedulePersistLoadedSkills(runtime);
  }
}

export function isSkillReattachEntry(entry: RuntimeMessageEntry): boolean {
  return entry.kind === "attachment" && entry.metadata.source === SKILL_REATTACH_SOURCE;
}

function stillAvailable(record: LoadedSkillRecord, catalog: readonly SkillMetadata[] | undefined): boolean {
  if (!catalog) return true;
  return catalog.some(
    (skill) => skill.name === record.name || (record.qualifiedName !== undefined && skill.qualifiedName === record.qualifiedName),
  );
}

function tokensOf(text: string): number {
  return Math.ceil(text.length / ESTIMATED_TOKEN_CHAR_DIVISOR);
}

function fitBody(record: LoadedSkillRecord, tokenBudget: number): string {
  const limit = Math.min(tokenBudget, SKILL_REATTACH_PER_SKILL_TOKENS);
  if (tokensOf(record.content) <= limit) return record.content;
  const kept = record.content.slice(0, Math.max(0, limit * ESTIMATED_TOKEN_CHAR_DIVISOR));
  const pointer = record.path ? `full file: ${record.path}` : "the full text is no longer available";
  return `${kept}\n[Skill truncated to fit the budget after compaction; ${pointer}]`;
}

/**
 * The attachment for the next request after a compaction, or undefined when none is pending. A skill that
 * is no longer in the catalog (turned off or removed since it was loaded) is left out; the rest are kept
 * newest first within the total budget, and a skill that no longer fits is named with its file instead.
 */
export function takeSkillReattachEntry(
  runtime: object,
  catalog: readonly SkillMetadata[] | undefined,
): RuntimeAttachmentEntry | undefined {
  const state = states.get(runtime);
  if (!state?.pending) return undefined;
  state.pending = false;
  schedulePersistLoadedSkills(runtime);
  const records = [...state.loaded.values()].reverse().filter((record) => stillAvailable(record, catalog));
  if (records.length === 0) return undefined;
  let remaining = SKILL_REATTACH_TOTAL_TOKENS;
  const bodies: string[] = [];
  const omitted: string[] = [];
  for (const record of records) {
    if (remaining <= 0) {
      omitted.push(record.path ? `${record.name} (file: ${record.path})` : record.name);
      continue;
    }
    const body = fitBody(record, remaining);
    remaining -= tokensOf(body);
    bodies.push(`<skill_content name="${record.name}">\n${body}\n</skill_content>`);
  }
  const lines = [
    "Skills loaded earlier in this session, restored after the conversation was summarized. Keep following their instructions.",
    ...bodies.reverse(),
    ...(omitted.length > 0 ? [`Not restored (budget): ${omitted.join(", ")}. Load them again with the Skill tool if needed.`] : []),
  ];
  return systemReminderAttachmentEntry(SKILL_REATTACH_SOURCE, lines.join("\n\n"));
}
