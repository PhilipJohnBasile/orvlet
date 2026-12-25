// Organize tasks into collections with a model (specs/project-classification.md): the request, the
// validation of the model's answer and the plan the user applies. Pure.
import { firstJsonObject } from "@orvlet/shared/json-object";

export const ORGANIZATION_QUERY_SOURCE = "task_organization";
export const ORGANIZATION_MAX_TASKS = 100;
export const ORGANIZATION_MAX_NEW_COLLECTIONS = 8;
export const ORGANIZATION_MAX_OUTPUT_TOKENS = 2048;
export const ORGANIZATION_TIMEOUT_MS = 120_000;
const NAME_MAX = 60;
const DESCRIPTION_MAX = 200;
export const SCHEDULED_COLLECTION_ID = "orvlet-default-group-cron";

export interface OrganizationTask {
  taskId: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface OrganizationCollection {
  id: string;
  title: string;
  description?: string;
}

export interface OrganizationRequest {
  tasks: Array<OrganizationTask & { folder: string }>;
  collections: OrganizationCollection[];
  messages: Array<{ role: "system" | "user"; content: string }>;
}

function folderName(path: string): string {
  return path.split(/[\\/]/u).filter(Boolean).at(-1) ?? path;
}

/** Unfiled tasks (at most 100, as given) and the user's collections (not Scheduled). */
export function buildOrganizationRequest(
  unfiled: readonly OrganizationTask[],
  collections: readonly OrganizationCollection[],
): OrganizationRequest {
  const tasks = unfiled.slice(0, ORGANIZATION_MAX_TASKS).map((task) => ({ ...task, folder: folderName(task.workspacePath) }));
  const userCollections = collections.filter((collection) => collection.id !== SCHEDULED_COLLECTION_ID);
  const payload = {
    tasks: tasks.map((task) => ({ taskId: task.taskId, title: task.title, folder: task.folder })),
    collections: userCollections.map((collection) => ({ name: collection.title, description: collection.description ?? "" })),
  };
  return {
    tasks,
    collections: userCollections,
    messages: [
      {
        role: "system",
        content: [
          "You organize a developer's tasks into collections (named groups of related conversations).",
          "Put each task into the best existing collection, or into a new collection when none fits and several tasks share a theme. Leave a task out when nothing fits.",
          `Create at most ${ORGANIZATION_MAX_NEW_COLLECTIONS} new collections; names are short (at most ${NAME_MAX} characters).`,
          "Write a one-sentence description for every collection you use or create.",
          'Answer with exactly one JSON object and nothing else: {"assignments": [{"taskId": "...", "collection": "..."}], "collections": [{"name": "...", "description": "..."}]}.',
        ].join("\n"),
      },
      { role: "user", content: JSON.stringify(payload, null, 2) },
    ],
  };
}

export interface OrganizationAssignment {
  taskId: string;
  title: string;
  folder: string;
  workspacePath: string;
  workspaceIdentity?: string;
  collection: string;
  /** The existing collection's id, or null when it would be created. */
  groupId: string | null;
}

export interface OrganizationDescription {
  collection: string;
  groupId: string | null;
  description: string;
}

export interface OrganizationPlan {
  assignments: OrganizationAssignment[];
  descriptions: OrganizationDescription[];
  newCollections: string[];
}

function cleanName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.replace(/\s+/gu, " ").trim();
  return name && name.length <= NAME_MAX ? name : null;
}

export type OrganizationParse = { ok: true; plan: OrganizationPlan } | { ok: false; error: string };

export function parseOrganizationAnswer(text: string, request: OrganizationRequest): OrganizationParse {
  const value = firstJsonObject(text) as { assignments?: unknown; collections?: unknown } | null;
  if (!value || typeof value !== "object" || !Array.isArray(value.assignments)) {
    return { ok: false, error: "The model's answer is not an organization proposal." };
  }
  const tasks = new Map(request.tasks.map((task) => [task.taskId, task]));
  const existing = new Map(request.collections.map((collection) => [collection.title.toLowerCase(), collection]));
  const newCollections: string[] = [];
  const resolve = (name: string): { collection: string; groupId: string | null } | null => {
    const match = existing.get(name.toLowerCase());
    if (match) return { collection: match.title, groupId: match.id };
    const known = newCollections.find((entry) => entry.toLowerCase() === name.toLowerCase());
    if (known) return { collection: known, groupId: null };
    if (newCollections.length >= ORGANIZATION_MAX_NEW_COLLECTIONS) return null;
    newCollections.push(name);
    return { collection: name, groupId: null };
  };
  const assignments: OrganizationAssignment[] = [];
  const assigned = new Set<string>();
  for (const entry of value.assignments as Array<{ taskId?: unknown; collection?: unknown }>) {
    if (!entry || typeof entry !== "object" || typeof entry.taskId !== "string") continue;
    const task = tasks.get(entry.taskId);
    const name = cleanName(entry.collection);
    if (!task || !name || assigned.has(task.taskId)) continue;
    const target = resolve(name);
    if (!target) continue;
    assigned.add(task.taskId);
    assignments.push({
      taskId: task.taskId,
      title: task.title,
      folder: task.folder,
      workspacePath: task.workspacePath,
      ...(task.workspaceIdentity ? { workspaceIdentity: task.workspaceIdentity } : {}),
      ...target,
    });
  }
  const descriptions: OrganizationDescription[] = [];
  const described = new Set<string>();
  for (const entry of Array.isArray(value.collections) ? (value.collections as Array<{ name?: unknown; description?: unknown }>) : []) {
    const name = entry && typeof entry === "object" ? cleanName(entry.name) : null;
    if (!name || typeof entry.description !== "string") continue;
    const match = existing.get(name.toLowerCase());
    const pending = newCollections.find((candidate) => candidate.toLowerCase() === name.toLowerCase());
    const collection = match?.title ?? pending;
    if (!collection || described.has(collection.toLowerCase())) continue;
    const description = entry.description.replace(/\s+/gu, " ").trim().slice(0, DESCRIPTION_MAX);
    if (!description) continue;
    described.add(collection.toLowerCase());
    descriptions.push({ collection, groupId: match?.id ?? null, description });
  }
  return { ok: true, plan: { assignments, descriptions, newCollections } };
}

export interface OrganizationApplyTarget {
  createTaskGroup(params: { title: string }): Promise<{ id: string }>;
  setTaskCollection(params: { workspacePath: string; workspaceIdentity?: string; taskId: string; groupId: string }): Promise<void>;
  setTaskGroupDescription(params: { groupId: string; description: string }): Promise<unknown>;
}

/** Applies the checked parts of the plan: new collections, memberships, descriptions. */
export async function applyOrganizationPlan(
  plan: OrganizationPlan,
  checked: { assignments: ReadonlySet<string>; descriptions: ReadonlySet<string> },
  descriptionEdits: ReadonlyMap<string, string>,
  target: OrganizationApplyTarget,
): Promise<{ created: number; moved: number; described: number }> {
  const chosenAssignments = plan.assignments.filter((entry) => checked.assignments.has(entry.taskId));
  const chosenDescriptions = plan.descriptions.filter((entry) => checked.descriptions.has(entry.collection));
  const needed = new Set<string>([
    ...chosenAssignments.filter((entry) => entry.groupId === null).map((entry) => entry.collection),
    ...chosenDescriptions.filter((entry) => entry.groupId === null).map((entry) => entry.collection),
  ]);
  const createdIds = new Map<string, string>();
  for (const name of plan.newCollections) {
    if (!needed.has(name)) continue;
    createdIds.set(name, (await target.createTaskGroup({ title: name })).id);
  }
  let moved = 0;
  for (const entry of chosenAssignments) {
    const groupId = entry.groupId ?? createdIds.get(entry.collection);
    if (!groupId) continue;
    await target.setTaskCollection({
      workspacePath: entry.workspacePath,
      ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
      taskId: entry.taskId,
      groupId,
    });
    moved += 1;
  }
  let described = 0;
  for (const entry of chosenDescriptions) {
    const groupId = entry.groupId ?? createdIds.get(entry.collection);
    if (!groupId) continue;
    await target.setTaskGroupDescription({ groupId, description: descriptionEdits.get(entry.collection) ?? entry.description });
    described += 1;
  }
  return { created: createdIds.size, moved, described };
}
