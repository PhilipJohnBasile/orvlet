// Settings → Memory review and revisions for one project folder, run by the management agent
// (specs/memory-review-corrections.md, "Protocol"). The folder is named by its id under the CLI's
// own `memories/projects` folder; anything else, a link on the way or a missing folder is refused
// before any read. Every change goes through the file memory store.

import { join } from "node:path";
import type { FileSystemPort } from "@orvlet/contracts";
import {
  reviewFeedbackBody,
  reviewFeedbackDescription,
  reviewFeedbackMemoryName,
  type ReviewFeedbackBinding,
} from "@orvlet/shared/review-feedback-memory";

import type { MemoryExclusionInput } from "./exclusions.js";
import { cliStorageRootFromMemoryRoot, resolveProjectMemoryRoot } from "./project-root.js";
import { buildMemoryView } from "./memory-views.js";
import { MEMORY_PROVIDER_CONFIG_FILE_NAME } from "./provider.js";
import { buildMemoryReview, type MemoryReview } from "./review.js";
import { FileMemoryStore, MemoryStoreError } from "./store.js";
import {
  addMemoryExclusion,
  deleteMemories,
  editMemoryByUser,
  removeMemoryExclusion,
  restoreReplacedMemory,
  disableSensitiveTopics,
  enableSensitiveTopics,
  importMemoryEntries,
  reviewSensitiveNotices,
  type MemoryImportEntryInput,
} from "./store-revisions.js";

/** `<slug>-<16 hex>`, as `resolveProjectMemoryRoot` names a project's folder. */
export const MEMORY_FOLDER_ID_PATTERN = /^[a-z0-9._-]{1,48}-[a-f0-9]{16}$/u;

export type MemoryRevisionAction =
  | { action: "edit"; name: string; description?: string; body?: string }
  | { action: "delete"; names: string[] }
  | { action: "exclude"; exclusion: MemoryExclusionInput }
  | { action: "removeExclusion"; exclusionId: string }
  | { action: "restore"; name: string }
  | { action: "retainReviewFeedback"; bindings: ReviewFeedbackBinding[] }
  | { action: "importMemories"; entries: MemoryImportEntryInput[] }
  | { action: "setIncludeSensitive"; enabled: boolean }
  | { action: "reviewSensitive"; ids: string[] | "all" };

interface FolderInput {
  fileSystem: FileSystemPort;
  cliStorageRoot: string;
  folderId: string;
  now?: () => number;
}

/** The memory folder of a project id, checked to be a plain folder inside the CLI storage root. */
export async function resolveReviewMemoryFolder(input: FolderInput): Promise<string> {
  if (!MEMORY_FOLDER_ID_PATTERN.test(input.folderId) || input.folderId.startsWith(".")) {
    throw new MemoryStoreError("That is not a project memory folder.");
  }
  const projectsRoot = join(input.cliStorageRoot, "memories", "projects");
  const memoryRoot = join(projectsRoot, input.folderId, "memory");
  const stat = async (path: string) => {
    try {
      return await input.fileSystem.stat({ path });
    } catch {
      return undefined;
    }
  };
  const [projects, folder] = await Promise.all([stat(projectsRoot), stat(memoryRoot)]);
  if (!projects || projects.kind !== "directory" || !folder || folder.kind !== "directory") {
    throw new MemoryStoreError("This project has no memory folder on this Mac.");
  }
  const expected = join(projects.realPath ?? projectsRoot, input.folderId, "memory");
  if (folder.realPath !== undefined && folder.realPath !== expected) {
    throw new MemoryStoreError("This project's memory folder is a link to somewhere else; it is not reviewed.");
  }
  return memoryRoot;
}

function openStore(input: FolderInput, memoryRoot: string): FileMemoryStore {
  return new FileMemoryStore({ fileSystem: input.fileSystem, rootDir: memoryRoot, ...(input.now ? { now: input.now } : {}) });
}

export async function reviewProjectMemoryFolder(input: FolderInput & { timeZone?: string }): Promise<MemoryReview> {
  const memoryRoot = await resolveReviewMemoryFolder(input);
  return buildMemoryReview(openStore(input, memoryRoot), input.timeZone ? { timeZone: input.timeZone } : {});
}

/** Applies one Settings revision; returns an English summary and the folder's new revision. */
export async function reviseProjectMemoryFolder(
  input: FolderInput & { revision: MemoryRevisionAction },
): Promise<{ message: string; revision: number }> {
  // Saving review feedback may be the project's first memory: its folder is created first (row 1714).
  if (input.revision.action === "retainReviewFeedback" && MEMORY_FOLDER_ID_PATTERN.test(input.folderId) && !input.folderId.startsWith(".")) {
    await input.fileSystem.createDirectory({ path: join(input.cliStorageRoot, "memories", "projects", input.folderId, "memory") }).catch(() => undefined);
  }
  const memoryRoot = await resolveReviewMemoryFolder(input);
  const store = openStore(input, memoryRoot);
  const message = await applyRevision(store, input.revision);
  return { message, revision: (await store.readState()).revision };
}

/**
 * A memory source was deleted (specs/memory-review-corrections.md, "Deleting a source task"): the
 * deleted tasks become `sourceDeleted` exclusions of the project's memory folder, so every memory
 * derived only from them is hidden from every view and listed for review (Edit keeps it, Delete
 * removes it), and their merged sections leave the memories that have other sources. Idempotent;
 * a project without a memory folder changes nothing. Returns how many memories became hidden.
 */
export async function markMemorySourcesDeleted(input: {
  fileSystem: FileSystemPort;
  cliStorageRoot: string;
  workspacePath: string;
  workspaceIdentity?: string;
  taskIds: readonly string[];
  now?: () => number;
}): Promise<{ hidden: string[]; revision: number }> {
  const memoryRoot = resolveProjectMemoryRoot({
    cliStorageRoot: input.cliStorageRoot,
    workspacePath: input.workspacePath,
    ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
  });
  try {
    const folder = await input.fileSystem.stat({ path: memoryRoot });
    if (folder.kind !== "directory") return { hidden: [], revision: 0 };
  } catch {
    return { hidden: [], revision: 0 };
  }
  const store = new FileMemoryStore({ fileSystem: input.fileSystem, rootDir: memoryRoot, ...(input.now ? { now: input.now } : {}) });
  const before = new Set(buildMemoryView(await store.list(), (await store.readState()).exclusions).hidden.map((entry) => entry.record.name));
  for (const taskId of new Set(input.taskIds)) await addMemoryExclusion(store, { kind: "sourceDeleted", taskId });
  const state = await store.readState();
  const after = buildMemoryView(await store.list(), state.exclusions).hidden.filter(
    (entry) => entry.exclusion.kind === "sourceDeleted" && !before.has(entry.record.name),
  );
  return { hidden: after.map((entry) => entry.record.name), revision: state.revision };
}

async function applyRevision(store: FileMemoryStore, revision: MemoryRevisionAction): Promise<string> {
  switch (revision.action) {
    case "edit": {
      const record = await editMemoryByUser(store, revision.name, {
        ...(revision.description !== undefined ? { description: revision.description } : {}),
        ...(revision.body !== undefined ? { body: revision.body } : {}),
      });
      return `Saved your changes to ${record.name}.`;
    }
    case "delete": {
      const result = await deleteMemories(store, revision.names);
      const parts = [
        result.deleted.length
          ? `Deleted ${result.deleted.join(", ")} permanently, with its archived copies, index line, cached vector and undo records.`
          : "Nothing was deleted.",
      ];
      if (result.strippedFrom.length) parts.push(`Removed its merged text from ${result.strippedFrom.join(", ")}.`);
      if (result.missing.length) parts.push(`Not found: ${result.missing.join(", ")}.`);
      if (await hasMemoryProvider(store)) parts.push("Remove it from your memory provider too; Settings cannot run the provider command.");
      return parts.join(" ");
    }
    case "exclude": {
      const exclusion = await addMemoryExclusion(store, revision.exclusion);
      return exclusion.kind === "phrase"
        ? `Memories about "${exclusion.phrase}" are hidden and will not be saved.`
        : exclusion.kind === "task"
          ? "Memories from that task are hidden and the task is no longer used as a memory source."
          : exclusion.kind === "sourceDeleted"
            ? "Memories that came only from that deleted task are hidden for your review."
            : "Excluded.";
    }
    case "removeExclusion": {
      const removed = await removeMemoryExclusion(store, revision.exclusionId);
      return removed.kind === "deleted" ? `"${removed.name}" may be saved again.` : "The exclusion was removed; matching memories are shown again.";
    }
    case "restore": {
      const record = await restoreReplacedMemory(store, revision.name);
      return `Restored ${record.name}; it is current again.`;
    }
    case "importMemories": {
      const outcome = await importMemoryEntries(store, revision.entries);
      const lines = [`Saved ${outcome.saved.length} of ${revision.entries.length} imported ${revision.entries.length === 1 ? "memory" : "memories"}.`];
      for (const skipped of outcome.skipped.slice(0, 5)) lines.push(`Not saved: "${skipped.description.slice(0, 60)}": ${skipped.reason}`);
      if (outcome.skipped.length > 5) lines.push(`And ${outcome.skipped.length - 5} more were not saved.`);
      return lines.join(" ");
    }
    case "setIncludeSensitive": {
      if (revision.enabled) {
        await enableSensitiveTopics(store);
        return "Include sensitive topics is on: memory may now save topics such as health, religion and politics, and each one is listed here for review. Government ID numbers and financial account numbers are still never saved.";
      }
      const result = await disableSensitiveTopics(store);
      return result.removed.length
        ? `Include sensitive topics is off. Removed ${result.removed.length} sensitive ${result.removed.length === 1 ? "memory" : "memories"}: ${result.removed.join(", ")}.`
        : "Include sensitive topics is off. No saved memory concerned a sensitive topic.";
    }
    case "reviewSensitive": {
      const marked = await reviewSensitiveNotices(store, revision.ids);
      return marked ? `Marked ${marked} sensitive ${marked === 1 ? "save" : "saves"} as reviewed.` : "Nothing to mark as reviewed.";
    }
    case "retainReviewFeedback": {
      const saved: string[] = [];
      for (const binding of revision.bindings) {
        const { record } = await store.retain({
          name: reviewFeedbackMemoryName(binding),
          description: reviewFeedbackDescription(binding),
          content: reviewFeedbackBody(binding),
          type: "feedback",
          layer: "semantic",
          reviewFeedback: binding,
        });
        saved.push(record.name);
      }
      return `Saved ${saved.length} review ${saved.length === 1 ? "comment" : "comments"} as project memories: ${saved.join(", ")}.`;
    }
  }
}

async function hasMemoryProvider(store: FileMemoryStore): Promise<boolean> {
  const cliStorageRoot = cliStorageRootFromMemoryRoot(store.rootDir);
  if (!cliStorageRoot) return false;
  try {
    await store.fileSystemPort.stat({ path: join(cliStorageRoot, MEMORY_PROVIDER_CONFIG_FILE_NAME) });
    return true;
  } catch {
    return false;
  }
}
