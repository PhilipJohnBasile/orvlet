// Persistence of attempt sets (specs/attempts.md, "Persistence"): one JSON file per set, written
// atomically, validated when read; an unreadable file is set aside and never overwritten.
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ATTEMPT_MAX_COUNT, type AttemptSetSnapshot, type AttemptStatus } from "@orvlet/shared";

export const ATTEMPT_MAX_CLOSED_SETS = 50;
const SET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const STATUSES = new Set<AttemptStatus>([
  "creating", "queued", "waiting-for-memory", "waiting-for-slot", "running", "completed", "failed", "stopped", "unknown", "applied", "removed",
]);

export function isAttemptSetId(value: unknown): value is string {
  return typeof value === "string" && SET_ID.test(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Runtime validation of a stored set; null when the file does not describe one. */
export function parseStoredAttemptSet(value: unknown): AttemptSetSnapshot | null {
  if (!isRecord(value) || value.version !== 1 || !isAttemptSetId(value.setId)) return null;
  if (typeof value.workspacePath !== "string" || typeof value.prompt !== "string" || typeof value.title !== "string") return null;
  if (typeof value.projectKey !== "string" || typeof value.createdAt !== "number" || typeof value.updatedAt !== "number") return null;
  if (!["running", "ready", "applied", "closed"].includes(String(value.status))) return null;
  if (!Array.isArray(value.attempts) || value.attempts.length === 0 || value.attempts.length > ATTEMPT_MAX_COUNT) return null;
  for (const attempt of value.attempts) {
    if (!isRecord(attempt) || typeof attempt.attemptId !== "string" || typeof attempt.index !== "number") return null;
    if (!STATUSES.has(attempt.status as AttemptStatus)) return null;
  }
  return value as unknown as AttemptSetSnapshot;
}

export interface AttemptStore {
  list(): Promise<AttemptSetSnapshot[]>;
  write(set: AttemptSetSnapshot): Promise<void>;
  remove(setId: string): Promise<void>;
}

export function createAttemptStore(options: {
  rootDir: () => string;
  now?: () => number;
  onWarning?: (message: string) => void;
}): AttemptStore {
  const now = options.now ?? Date.now;
  const fileOf = (setId: string) => join(options.rootDir(), `${setId}.json`);
  return {
    async list() {
      const root = options.rootDir();
      const names = await readdir(root).catch(() => [] as string[]);
      const sets: AttemptSetSnapshot[] = [];
      for (const name of names) {
        if (!name.endsWith(".json") || !isAttemptSetId(name.slice(0, -5))) continue;
        const path = join(root, name);
        let parsed: AttemptSetSnapshot | null = null;
        try {
          parsed = parseStoredAttemptSet(JSON.parse(await readFile(path, "utf8")));
        } catch {
          parsed = null;
        }
        if (parsed && parsed.setId === name.slice(0, -5)) {
          sets.push(parsed);
          continue;
        }
        const aside = `${path}.corrupt-${now()}`;
        await rename(path, aside).catch(() => undefined);
        options.onWarning?.(`An attempt set file could not be read and was set aside: ${aside}`);
      }
      return sets.sort((left, right) => right.createdAt - left.createdAt);
    },
    async write(set) {
      const root = options.rootDir();
      await mkdir(root, { recursive: true, mode: 0o700 });
      const target = fileOf(set.setId);
      const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(temp, `${JSON.stringify(set, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temp, target);
    },
    async remove(setId) {
      if (!isAttemptSetId(setId)) return;
      await rm(fileOf(setId), { force: true });
    },
  };
}
