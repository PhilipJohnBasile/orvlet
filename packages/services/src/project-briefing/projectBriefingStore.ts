// When each project was last briefed (specs/project-briefing.md, "Since when"): a private file under
// the data root, written atomically under the shared file lock, keyed by workspace key.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";

const FILE_NAME = "last-briefing-v1.json";
const MAX_ENTRIES = 500;

export interface ProjectBriefingStore {
  lastBriefingAt(workspaceKey: string): Promise<number | undefined>;
  recordBriefing(workspaceKey: string, at: number): Promise<void>;
}

type StoredFile = { version: 1; projects: Record<string, number> };

async function readStored(path: string): Promise<StoredFile> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, projects: {} };
    throw new Error("The briefing history could not be read.", { cause: error });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error("The briefing history is invalid; the original file was preserved.", { cause: error });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("The briefing history is invalid; the original file was preserved.");
  const record = parsed as Record<string, unknown>;
  const projects = record.projects;
  if (record.version !== 1 || Object.keys(record).some((key) => key !== "version" && key !== "projects") ||
      !projects || typeof projects !== "object" || Array.isArray(projects))
    throw new Error("The briefing history format is unsupported; the original file was preserved.");
  const entries = Object.entries(projects);
  if (entries.some(([key, value]) => !key || typeof value !== "number" || !Number.isFinite(value) || value <= 0))
    throw new Error("The briefing history contains invalid entries; the original file was preserved.");
  return { version: 1, projects: Object.fromEntries(entries) as Record<string, number> };
}

export function createProjectBriefingStore(dataRoot: () => string): ProjectBriefingStore {
  const filePath = () => join(dataRoot(), "project-briefing", FILE_NAME);
  return {
    async lastBriefingAt(workspaceKey) {
      const { projects } = await readStored(filePath());
      return Object.hasOwn(projects, workspaceKey) ? projects[workspaceKey] : undefined;
    },
    async recordBriefing(workspaceKey, at) {
      if (!workspaceKey || !Number.isFinite(at) || at <= 0) throw new Error("The briefing history entry is invalid.");
      const path = filePath();
      await withFileLock(path, async () => {
        const stored = await readStored(path);
        stored.projects = { ...stored.projects, [workspaceKey]: at };
        const entries = Object.entries(stored.projects).sort((left, right) => right[1] - left[1]).slice(0, MAX_ENTRIES);
        await atomicWritePrivateTextFile(path, `${JSON.stringify({ version: 1, projects: Object.fromEntries(entries) }, null, 2)}\n`);
      });
    },
  };
}
