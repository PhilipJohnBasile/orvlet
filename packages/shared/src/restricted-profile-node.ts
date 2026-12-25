// Reads and writes the restricted profile file (specs/restricted-profile.md):
// `~/.orvlet/cli/restricted-profile.json` on the machine that runs the agent, and its history
// `restricted-profile.json.history` (earlier versions, newest last) for "Undo last change". Every
// decision reads the file again (no cache), so a change applies to the next call in every process.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "./node/privateFilePersistence.js";
import {
  EMPTY_RESTRICTED_PROFILE_FILE,
  RESTRICTED_PROFILE_FILE_NAME,
  RESTRICTED_PROFILE_HISTORY_FILE_NAME,
  RESTRICTED_PROFILE_MAX_HISTORY,
  RESTRICTED_PROFILE_NOT_COVERED,
  RESTRICTED_PROFILE_ROUTES,
  parseRestrictedProfileText,
  resolveRestrictedProfileState,
  restrictedProfileFileSchema,
  serializeRestrictedProfile,
  type ManagedRestrictedProfile,
  type RestrictedProfileFile,
  type RestrictedProfileState,
} from "./restricted-profile.js";
import {
  applyRestrictedProfileChange,
  type RestrictedProfileChangeRequest,
  type RestrictedProfileView,
} from "./restricted-profile-change.js";

export function restrictedProfileHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || homedir();
}

export function restrictedProfilePath(home: string = restrictedProfileHome()): string {
  return join(home, ".orvlet", "cli", RESTRICTED_PROFILE_FILE_NAME);
}

export function restrictedProfileHistoryPath(home: string = restrictedProfileHome()): string {
  return join(home, ".orvlet", "cli", RESTRICTED_PROFILE_HISTORY_FILE_NAME);
}

interface LoadOptions {
  home?: string;
  /** The administrator's part; the caller passes what it read from managed-requirements.json. */
  managed?: ManagedRestrictedProfile | null;
}

function readErrorMessage(error: unknown): string {
  return `The restricted profile file could not be read (${(error as NodeJS.ErrnoException).code ?? "error"}).`;
}

/** The profile of this machine. A file that exists but cannot be used keeps the profile on (fail closed). */
export async function loadRestrictedProfileState(options: LoadOptions = {}): Promise<RestrictedProfileState> {
  const filePath = restrictedProfilePath(options.home);
  try {
    const text = await readFile(filePath, "utf8");
    return resolveRestrictedProfileState({ filePath, text, managed: options.managed ?? null });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return resolveRestrictedProfileState({ filePath, managed: options.managed ?? null });
    return resolveRestrictedProfileState({ filePath, readError: readErrorMessage(error), managed: options.managed ?? null });
  }
}

/** Synchronous variant for the agent's synchronous configuration factory only. */
export function loadRestrictedProfileStateSync(options: LoadOptions = {}): RestrictedProfileState {
  const filePath = restrictedProfilePath(options.home);
  try {
    const text = readFileSync(filePath, "utf8");
    return resolveRestrictedProfileState({ filePath, text, managed: options.managed ?? null });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return resolveRestrictedProfileState({ filePath, managed: options.managed ?? null });
    return resolveRestrictedProfileState({ filePath, readError: readErrorMessage(error), managed: options.managed ?? null });
  }
}

type FileRead = { ok: true; profile: RestrictedProfileFile; text?: string } | { ok: false; error: string };

async function readProfileFile(path: string): Promise<FileRead> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, profile: { ...EMPTY_RESTRICTED_PROFILE_FILE, exceptions: [] } };
    return { ok: false, error: readErrorMessage(error) };
  }
  const parsed = parseRestrictedProfileText(text);
  return parsed.ok ? { ok: true, profile: parsed.profile, text } : { ok: false, error: `${parsed.error} Fix or remove ${path}.` };
}

interface HistoryEntry {
  savedAt: string;
  profile: RestrictedProfileFile;
}

async function readHistory(path: string): Promise<HistoryEntry[]> {
  try {
    const raw = JSON.parse(await readFile(path, "utf8")) as { version?: number; entries?: unknown };
    if (raw.version !== 1 || !Array.isArray(raw.entries)) return [];
    const entries: HistoryEntry[] = [];
    for (const entry of raw.entries) {
      const savedAt = (entry as { savedAt?: unknown })?.savedAt;
      const parsed = restrictedProfileFileSchema.safeParse((entry as { profile?: unknown })?.profile);
      // A damaged entry is skipped: undo never restores something that does not validate.
      if (typeof savedAt === "string" && parsed.success) entries.push({ savedAt, profile: parsed.data });
    }
    return entries;
  } catch {
    return [];
  }
}

async function writeHistory(path: string, entries: HistoryEntry[]): Promise<void> {
  const kept = entries.slice(-RESTRICTED_PROFILE_MAX_HISTORY);
  await atomicWritePrivateTextFile(path, `${JSON.stringify({ version: 1, entries: kept }, null, 2)}\n`);
}

export type RestrictedProfileWriteResult = { ok: true; state: RestrictedProfileState; message: string } | { ok: false; error: string };

/**
 * Applies one change under the file lock and keeps the previous version in the history.
 * `rollback` restores the newest history entry (and removes it from the history).
 */
export async function changeRestrictedProfile(
  request: RestrictedProfileChangeRequest,
  options: LoadOptions & { now?: number } = {},
): Promise<RestrictedProfileWriteResult> {
  const filePath = restrictedProfilePath(options.home);
  const historyPath = restrictedProfileHistoryPath(options.home);
  const now = options.now ?? Date.now();
  const outcome = await withFileLock(filePath, async (): Promise<{ ok: true; message: string } | { ok: false; error: string }> => {
    const current = await readProfileFile(filePath);
    const history = await readHistory(historyPath);
    if (request.action === "rollback") {
      const previous = history.pop();
      if (!previous) return { ok: false, error: "There is no earlier version to restore." };
      await atomicWritePrivateTextFile(filePath, serializeRestrictedProfile(previous.profile));
      await writeHistory(historyPath, history);
      return { ok: true, message: `Restored the version saved ${previous.savedAt}.` };
    }
    if (!current.ok) return { ok: false, error: current.error };
    if (request.action === "disable" && options.managed?.required === true) {
      return { ok: false, error: "Your administrator requires the restricted profile on this computer." };
    }
    const change =
      request.action === "add-exception"
        ? { ...request, id: randomBytes(4).toString("hex") }
        : request;
    const next = applyRestrictedProfileChange(current.profile, change, now);
    if (!next.ok) return next;
    if (current.text !== undefined) {
      history.push({ savedAt: new Date(now).toISOString(), profile: current.profile });
    } else {
      // No file yet: undo goes back to "off, no exceptions".
      history.push({ savedAt: new Date(now).toISOString(), profile: { ...EMPTY_RESTRICTED_PROFILE_FILE, exceptions: [] } });
    }
    await atomicWritePrivateTextFile(filePath, serializeRestrictedProfile(next.profile));
    await writeHistory(historyPath, history);
    const message =
      request.action === "enable"
        ? "The restricted profile is on."
        : request.action === "disable"
          ? "The restricted profile is off. Your own settings apply again."
          : request.action === "add-exception"
            ? `Added exception ${next.profile.exceptions.at(-1)!.id}.`
            : request.action === "remove-exception"
              ? `Removed exception ${request.id}.`
              : "Removed expired exceptions.";
    return { ok: true, message };
  });
  if (!outcome.ok) return outcome;
  return { ok: true, message: outcome.message, state: await loadRestrictedProfileState(options) };
}

export async function restrictedProfileView(options: LoadOptions & { now?: number } = {}): Promise<RestrictedProfileView> {
  const [state, history] = await Promise.all([
    loadRestrictedProfileState(options),
    readHistory(restrictedProfileHistoryPath(options.home)),
  ]);
  return {
    state,
    historyLength: history.length,
    routes: RESTRICTED_PROFILE_ROUTES,
    notCovered: RESTRICTED_PROFILE_NOT_COVERED,
    now: new Date(options.now ?? Date.now()).toISOString(),
  };
}
