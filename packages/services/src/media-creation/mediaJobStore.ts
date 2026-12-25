// One JSON file per media job, written atomically, validated on read; an unreadable file is set
// aside and never overwritten (specs/media-creation-jobs.md, "Durability").
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MediaJobRecord, MediaJobState } from "./mediaCreationTypes.js";

const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const STATES = new Set<MediaJobState>([
  "submitting", "queued", "running", "canceling", "succeeded", "failed", "canceled", "timed-out", "interrupted", "submission-unknown",
]);

export function parseStoredMediaJob(value: unknown): MediaJobRecord | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const v = value as Record<string, unknown>;
  if (v.version !== 1 || typeof v.jobId !== "string" || !JOB_ID.test(v.jobId)) return null;
  for (const key of ["workspaceIdentity", "workspacePath", "routeId", "provider", "model", "prompt"]) {
    if (typeof v[key] !== "string") return null;
  }
  if (!["local", "external"].includes(String(v.routeKind))) return null;
  if (!["image", "audio", "music", "video", "document", "model3d"].includes(String(v.modality))) return null;
  if (!STATES.has(v.state as MediaJobState)) return null;
  if (!Array.isArray(v.artifacts) || !Array.isArray(v.history)) return null;
  if (typeof v.createdAt !== "number" || typeof v.updatedAt !== "number" || typeof v.count !== "number") return null;
  return value as MediaJobRecord;
}

export interface MediaJobStore {
  list(): Promise<MediaJobRecord[]>;
  write(job: MediaJobRecord): Promise<void>;
}

export function createMediaJobStore(options: {
  rootDir: () => string;
  now?: () => number;
  onWarning?: (message: string) => void;
}): MediaJobStore {
  const now = options.now ?? Date.now;
  return {
    async list() {
      const root = options.rootDir();
      const names = await readdir(root).catch(() => [] as string[]);
      const jobs: MediaJobRecord[] = [];
      for (const name of names) {
        if (!name.endsWith(".json") || !JOB_ID.test(name.slice(0, -5))) continue;
        const path = join(root, name);
        let parsed: MediaJobRecord | null = null;
        try {
          parsed = parseStoredMediaJob(JSON.parse(await readFile(path, "utf8")));
        } catch {
          parsed = null;
        }
        if (parsed && parsed.jobId === name.slice(0, -5)) {
          jobs.push(parsed);
          continue;
        }
        const aside = `${path}.corrupt-${now()}`;
        await rename(path, aside).catch(() => undefined);
        options.onWarning?.(`A media job file could not be read and was set aside: ${aside}`);
      }
      return jobs.sort((a, b) => b.createdAt - a.createdAt);
    },
    async write(job) {
      const root = options.rootDir();
      await mkdir(root, { recursive: true, mode: 0o700 });
      const target = join(root, `${job.jobId}.json`);
      const temp = `${target}.${randomBytes(4).toString("hex")}.tmp`;
      await writeFile(temp, `${JSON.stringify(job, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      await rename(temp, target);
    },
  };
}
