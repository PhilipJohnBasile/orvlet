// A workspace's own action list (specs/project-environments.md, "Repository actions and workspace overrides"): kept by
// the Host beside the trust records, never in the repository. An entry replaces a repository action of the same name,
// hides it, or adds one; `mergeWorkspaceActions` applies it. Nothing here runs anything.
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { PROJECT_ENVIRONMENT_ACTION_ICONS, WORKSPACE_ACTION_ENTRIES_MAX, type ProjectEnvironmentAction, type WorkspaceActionEntry } from "@orvlet/shared";
import { atomicWritePrivateTextFile, backupCorruptFile, withFileLock } from "@orvlet/shared/node";
import { z } from "zod";
import { getOrvletDataRootDir } from "#src/paths.js";
import { slugifyEnvironmentName } from "./environmentFile.js";

const MAX_COMMAND_CHARS = 64 * 1024;
const entrySchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  command: z.string().max(MAX_COMMAND_CHARS).optional(),
  icon: z.enum(PROJECT_ENVIRONMENT_ACTION_ICONS).optional(),
  shortcut: z.number().int().min(1).max(9).optional(),
  runOnSettle: z.boolean().optional(),
  stopOnSettle: z.boolean().optional(),
  hidden: z.boolean().optional(),
});
const storeSchema = z.strictObject({
  schemaVersion: z.literal(1),
  workspaces: z.record(z.string().min(1), z.strictObject({ actions: z.array(entrySchema).max(WORKSPACE_ACTION_ENTRIES_MAX) })),
});

export class WorkspaceActionsError extends Error {}

export function getDefaultWorkspaceActionsPath(): string {
  return join(getOrvletDataRootDir(), "workspace-actions-v1.json");
}

/** Validates a list the user edited: names are unique by slug, a visible entry has a command, shortcuts are unique. */
export function validateWorkspaceActionEntries(input: unknown): WorkspaceActionEntry[] {
  const parsed = z.array(entrySchema).max(WORKSPACE_ACTION_ENTRIES_MAX).safeParse(input);
  if (!parsed.success) throw new WorkspaceActionsError(parsed.error.issues[0]?.message ?? "The action list is not valid.");
  const ids = new Set<string>();
  const shortcuts = new Set<number>();
  for (const entry of parsed.data) {
    const id = slugifyEnvironmentName(entry.name);
    if (!id) throw new WorkspaceActionsError(`"${entry.name}" is not a usable action name.`);
    if (ids.has(id)) throw new WorkspaceActionsError(`Two actions are named "${entry.name}".`);
    ids.add(id);
    if (!entry.hidden && !entry.command?.trim()) throw new WorkspaceActionsError(`"${entry.name}" needs a command.`);
    if (entry.shortcut !== undefined && !entry.hidden) {
      if (shortcuts.has(entry.shortcut)) throw new WorkspaceActionsError(`Shortcut ${entry.shortcut} is used twice.`);
      shortcuts.add(entry.shortcut);
    }
  }
  return parsed.data.map((entry) => ({ ...entry, name: entry.name.trim() }));
}

/** Repository actions first (as the file lists them), with this workspace's replacements, hidden ones removed and additions last. */
export function mergeWorkspaceActions(
  repository: readonly ProjectEnvironmentAction[],
  local: readonly WorkspaceActionEntry[],
): ProjectEnvironmentAction[] {
  const byId = new Map(local.map((entry) => [slugifyEnvironmentName(entry.name), entry]));
  const used = new Set<string>();
  const merged: ProjectEnvironmentAction[] = [];
  for (const action of repository) {
    const entry = byId.get(action.id);
    if (!entry) {
      merged.push({ ...action, source: "repository" });
      continue;
    }
    used.add(action.id);
    if (entry.hidden) continue;
    merged.push({
      id: action.id,
      name: entry.name,
      command: entry.command ?? action.command,
      ...(entry.icon ?? action.icon ? { icon: entry.icon ?? action.icon } : {}),
      ...(entry.shortcut ?? action.shortcut ? { shortcut: entry.shortcut ?? action.shortcut } : {}),
      ...(entry.runOnSettle ?? action.runOnSettle ? { runOnSettle: true } : {}),
      ...(entry.stopOnSettle ?? action.stopOnSettle ? { stopOnSettle: true } : {}),
      source: "workspace",
      overrides: true,
    });
  }
  for (const entry of local) {
    const id = slugifyEnvironmentName(entry.name);
    if (used.has(id) || entry.hidden || !entry.command) continue;
    merged.push({
      id,
      name: entry.name,
      command: entry.command,
      ...(entry.icon ? { icon: entry.icon } : {}),
      ...(entry.shortcut !== undefined ? { shortcut: entry.shortcut } : {}),
      ...(entry.runOnSettle ? { runOnSettle: true } : {}),
      ...(entry.stopOnSettle ? { stopOnSettle: true } : {}),
      source: "workspace",
    });
  }
  return merged;
}

export interface WorkspaceActionsStore {
  get(workspaceKey: string): Promise<WorkspaceActionEntry[]>;
  set(workspaceKey: string, entries: WorkspaceActionEntry[]): Promise<void>;
}

/** File-backed; a corrupt file is backed up and read as empty (the repository's list alone applies). */
export function createWorkspaceActionsStore(filePath: string = getDefaultWorkspaceActionsPath()): WorkspaceActionsStore {
  async function read(): Promise<z.infer<typeof storeSchema>> {
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === "ENOENT") return { schemaVersion: 1, workspaces: {} };
      throw error;
    }
    try {
      return storeSchema.parse(JSON.parse(text));
    } catch {
      await backupCorruptFile(filePath).catch(() => null);
      return { schemaVersion: 1, workspaces: {} };
    }
  }
  return {
    async get(workspaceKey) {
      return (await read()).workspaces[workspaceKey]?.actions ?? [];
    },
    async set(workspaceKey, entries) {
      await withFileLock(filePath, async () => {
        const file = await read();
        if (entries.length === 0) delete file.workspaces[workspaceKey];
        else file.workspaces[workspaceKey] = { actions: entries };
        await atomicWritePrivateTextFile(filePath, `${JSON.stringify(file, null, 2)}\n`);
      });
    },
  };
}
