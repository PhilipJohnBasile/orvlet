// Spaces: named scopes over the sidebar (specs/sidebar-organization.md, "Spaces"). A Space only filters and orders
// what the sidebar shows. It never changes project identity, task ownership, collections' membership or folders.
// One owner: this store, persisted per window in local storage (presentation preference).
import { create } from "zustand";
import type { OrvletGroupedTaskView } from "@orvlet/services";
import type { BrowserStorageLike } from "@/lib/browserEnvironment.js";
import { getSafeLocalStorage } from "@/lib/browserEnvironment.js";
import { buildTaskWorkspaceKey } from "@/lib/taskQueryCache.js";

/** A task's key in a Space's pinned order: `<workspace key>:<task id>` (workspace identity rule). */
export function buildPinnedTaskKey(workspacePath: string, taskId: string, workspaceIdentity?: string): string {
  return `${buildTaskWorkspaceKey(workspacePath, workspaceIdentity)}:${taskId}`;
}

/**
 * Puts `key` back at `index` in a pinned order (row 3179, Undo of a rest action). An existing copy
 * moves to the index; the index is clamped to the list. Other keys keep their relative order.
 */
export function restorePinnedTaskKey(keys: readonly string[], key: string, index: number): string[] {
  const without = keys.filter((candidate) => candidate !== key);
  const at = Math.min(Math.max(0, Math.trunc(index) || 0), without.length);
  return [...without.slice(0, at), key, ...without.slice(at)];
}

export const SIDEBAR_SPACES_KEY = "orvlet-sidebar-spaces";
const MAX_SPACES = 20;
const MAX_ENTRIES = 200;
const MAX_NAME_LENGTH = 40;

export interface SidebarSpace {
  id: string;
  name: string;
  /** Ordered project identities: `workspaceIdentity?.trim() || workspacePath`. */
  projects: readonly string[];
  /** Ordered collection ids. A task from another project is in this Space only through one of these. */
  collections: readonly string[];
  /** Ordered pinned-task keys (`workspaceKey:taskId`) shown in this Space's Pinned section. */
  pinnedTasks?: readonly string[];
  /** Pinned-task titles, so the Space menu can list the order without loading every task. */
  pinnedTaskTitles?: Readonly<Record<string, string>>;
}

export interface SidebarSpacesState {
  spaces: readonly SidebarSpace[];
  /** `null` is the unscoped view: every project and collection. */
  activeSpaceId: string | null;
}

export const EMPTY_SIDEBAR_SPACES: SidebarSpacesState = { spaces: [], activeSpaceId: null };

function normalizeStrings(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed) seen.add(trimmed);
    if (seen.size >= MAX_ENTRIES) break;
  }
  return [...seen];
}

function normalizeTitles(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  const titles: Record<string, string> = {};
  let count = 0;
  for (const [key, title] of Object.entries(value)) {
    if (typeof title !== "string") continue;
    const cleanKey = key.trim();
    const cleanTitle = title.trim().slice(0, 120);
    if (!cleanKey || !cleanTitle) continue;
    titles[cleanKey] = cleanTitle;
    count += 1;
    if (count >= MAX_ENTRIES) break;
  }
  return titles;
}

export function normalizeSpaceName(value: unknown): string {
  return typeof value === "string" ? value.trim().slice(0, MAX_NAME_LENGTH) : "";
}

/** Tolerant normalization of stored or incoming state; unknown fields are ignored. */
export function normalizeSidebarSpaces(value: unknown): SidebarSpacesState {
  if (!value || typeof value !== "object") return EMPTY_SIDEBAR_SPACES;
  const raw = value as { spaces?: unknown; activeSpaceId?: unknown };
  const spaces: SidebarSpace[] = [];
  const ids = new Set<string>();
  if (Array.isArray(raw.spaces)) {
    for (const entry of raw.spaces) {
      if (!entry || typeof entry !== "object") continue;
      const candidate = entry as Record<string, unknown>;
      const id = typeof candidate.id === "string" ? candidate.id.trim() : "";
      const name = normalizeSpaceName(candidate.name);
      if (!id || !name || ids.has(id)) continue;
      ids.add(id);
      const pinnedTasks = normalizeStrings(candidate.pinnedTasks);
      const pinnedTaskTitles = normalizeTitles(candidate.pinnedTaskTitles);
      spaces.push({
        id,
        name,
        projects: normalizeStrings(candidate.projects),
        collections: normalizeStrings(candidate.collections),
        ...(pinnedTasks.length > 0 ? { pinnedTasks } : {}),
        ...(Object.keys(pinnedTaskTitles).length > 0 ? { pinnedTaskTitles } : {}),
      });
      if (spaces.length >= MAX_SPACES) break;
    }
  }
  const activeSpaceId =
    typeof raw.activeSpaceId === "string" && ids.has(raw.activeSpaceId) ? raw.activeSpaceId : null;
  return { spaces, activeSpaceId };
}

export function readSidebarSpaces(
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
): SidebarSpacesState {
  try {
    const raw = storage?.getItem(SIDEBAR_SPACES_KEY);
    return raw ? normalizeSidebarSpaces(JSON.parse(raw)) : EMPTY_SIDEBAR_SPACES;
  } catch {
    return EMPTY_SIDEBAR_SPACES;
  }
}

export function persistSidebarSpaces(
  state: SidebarSpacesState,
  storage: BrowserStorageLike | null = getSafeLocalStorage(),
): void {
  try {
    storage?.setItem(SIDEBAR_SPACES_KEY, JSON.stringify({ spaces: state.spaces, activeSpaceId: state.activeSpaceId }));
  } catch {
    // A preference write failure must not block sidebar interaction.
  }
}

export function findActiveSpace(state: SidebarSpacesState): SidebarSpace | null {
  return state.activeSpaceId ? (state.spaces.find((space) => space.id === state.activeSpaceId) ?? null) : null;
}

/**
 * Project tabs the active Space shows, in the Space's own project order. With no active Space every tab is
 * kept in its existing order. Tabs of projects not in the Space are hidden, never closed.
 */
export function filterProjectTabsBySpace<T extends { workspacePath: string; workspaceIdentity?: string | undefined }>(
  tabs: readonly T[],
  space: SidebarSpace | null,
): T[] {
  if (!space) return [...tabs];
  const identityOf = (tab: T) => tab.workspaceIdentity?.trim() || tab.workspacePath;
  const byIdentity = new Map(tabs.map((tab) => [identityOf(tab), tab] as const));
  const ordered: T[] = [];
  for (const identity of space.projects) {
    const tab = byIdentity.get(identity);
    if (tab) ordered.push(tab);
  }
  return ordered;
}

/**
 * The collections view inside a Space: the Space's collections (with their tasks from any project, which is how a
 * task appears in another Space) plus loose tasks that belong to the Space's projects. Other collections are hidden.
 */
export function filterGroupedViewBySpace(
  view: OrvletGroupedTaskView,
  space: SidebarSpace | null,
): OrvletGroupedTaskView {
  if (!space) return view;
  const collections = new Set(space.collections);
  const projects = new Set(space.projects);
  const nodes = view.nodes.filter((node) =>
    node.type === "group"
      ? collections.has(node.group.id)
      : projects.has(node.task.workspaceIdentity?.trim() || node.task.workspacePath),
  );
  return { nodes };
}

/** Identity New task should target: keep the remembered project when it is in the Space, else the Space's first. */
export function pickNewTaskProjectInSpace<T extends { workspacePath: string; workspaceIdentity?: string | null | undefined }>(
  projectTabs: readonly T[],
  space: SidebarSpace | null,
  preferred: T | undefined,
): T | undefined {
  if (!space) return preferred ?? projectTabs[0];
  const inSpace = filterProjectTabsBySpace(
    projectTabs.map((tab) => ({ ...tab, workspaceIdentity: tab.workspaceIdentity ?? undefined })),
    space,
  );
  const keep = preferred
    ? inSpace.find(
        (tab) =>
          tab.workspacePath === preferred.workspacePath &&
          (tab.workspaceIdentity ?? null) === (preferred.workspaceIdentity ?? null),
      )
    : undefined;
  const pick = keep ?? inSpace[0];
  if (!pick) return undefined;
  return projectTabs.find(
    (tab) =>
      tab.workspacePath === pick.workspacePath && (tab.workspaceIdentity ?? undefined) === pick.workspaceIdentity,
  );
}

interface SidebarSpacesStore extends SidebarSpacesState {
  createSpace: (name: string) => string | null;
  renameSpace: (id: string, name: string) => void;
  deleteSpace: (id: string) => void;
  setActiveSpace: (id: string | null) => void;
  toggleProject: (spaceId: string, projectIdentity: string) => void;
  toggleCollection: (spaceId: string, collectionId: string) => void;
  /** How many entries to move; positive moves down. */
  moveProject: (spaceId: string, projectIdentity: string, offset: number) => void;
  /** Keeps the existing order for tasks still pinned, appends new ones and drops removed ones. */
  syncPinnedTasks: (spaceId: string, entries: readonly { key: string; title: string }[]) => void;
  movePinnedTask: (spaceId: string, key: string, offset: number) => void;
  /** Undo of a rest action: the re-pinned task's key returns to its remembered index with its title. */
  restorePinnedTask: (spaceId: string, key: string, index: number, title: string) => void;
}

/** Moves one entry by `offset` positions; out-of-range moves return the same list. */
export function moveSpaceEntry<T>(list: readonly T[], entry: T, offset: number): readonly T[] {
  const index = list.indexOf(entry);
  const target = index + offset;
  if (index < 0 || target < 0 || target >= list.length) return list;
  const next = [...list];
  [next[index], next[target]] = [next[target]!, next[index]!];
  return next;
}

/** Applies an ordered pinned-task snapshot to a Space's saved order and titles. */
export function mergePinnedTaskEntries(
  currentKeys: readonly string[],
  entries: readonly { key: string; title: string }[],
): { keys: string[]; titles: Record<string, string> } {
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const key of currentKeys) {
    if (!seen.has(key) && entries.some((entry) => entry.key === key)) {
      seen.add(key);
      keys.push(key);
    }
  }
  for (const entry of entries) {
    if (seen.has(entry.key)) continue;
    seen.add(entry.key);
    keys.push(entry.key);
  }
  const titles: Record<string, string> = {};
  for (const entry of entries) {
    const title = entry.title.trim().slice(0, 120);
    if (title) titles[entry.key] = title;
  }
  return { keys, titles };
}

function commit(set: (partial: SidebarSpacesState) => void, next: SidebarSpacesState): void {
  const normalized = normalizeSidebarSpaces(next);
  set(normalized);
  persistSidebarSpaces(normalized);
}

function newSpaceId(existing: readonly SidebarSpace[]): string {
  const taken = new Set(existing.map((space) => space.id));
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const id = `space-${Math.random().toString(36).slice(2, 10)}`;
    if (!taken.has(id)) return id;
  }
  return `space-${Date.now().toString(36)}`;
}

function toggled(list: readonly string[], entry: string): string[] {
  return list.includes(entry) ? list.filter((item) => item !== entry) : [...list, entry];
}

export const useSidebarSpacesStore = create<SidebarSpacesStore>((set, get) => ({
  ...readSidebarSpaces(),
  createSpace: (name) => {
    const clean = normalizeSpaceName(name);
    const { spaces } = get();
    if (!clean || spaces.length >= MAX_SPACES) return null;
    const id = newSpaceId(spaces);
    commit(set, {
      spaces: [...spaces, { id, name: clean, projects: [], collections: [] }],
      activeSpaceId: id,
    });
    return id;
  },
  renameSpace: (id, name) => {
    const clean = normalizeSpaceName(name);
    if (!clean) return;
    const { spaces, activeSpaceId } = get();
    commit(set, { spaces: spaces.map((space) => (space.id === id ? { ...space, name: clean } : space)), activeSpaceId });
  },
  deleteSpace: (id) => {
    const { spaces, activeSpaceId } = get();
    commit(set, { spaces: spaces.filter((space) => space.id !== id), activeSpaceId: activeSpaceId === id ? null : activeSpaceId });
  },
  setActiveSpace: (id) => {
    const { spaces } = get();
    commit(set, { spaces, activeSpaceId: id });
  },
  toggleProject: (spaceId, projectIdentity) => {
    const { spaces, activeSpaceId } = get();
    commit(set, {
      spaces: spaces.map((space) =>
        space.id === spaceId ? { ...space, projects: toggled(space.projects, projectIdentity.trim()) } : space,
      ),
      activeSpaceId,
    });
  },
  toggleCollection: (spaceId, collectionId) => {
    const { spaces, activeSpaceId } = get();
    commit(set, {
      spaces: spaces.map((space) =>
        space.id === spaceId ? { ...space, collections: toggled(space.collections, collectionId.trim()) } : space,
      ),
      activeSpaceId,
    });
  },
  moveProject: (spaceId, projectIdentity, offset) => {
    const { spaces, activeSpaceId } = get();
    const identity = projectIdentity.trim();
    commit(set, {
      spaces: spaces.map((space) =>
        space.id === spaceId
          ? { ...space, projects: moveSpaceEntry(space.projects, identity, offset) }
          : space,
      ),
      activeSpaceId,
    });
  },
  syncPinnedTasks: (spaceId, entries) => {
    const { spaces, activeSpaceId } = get();
    let changed = false;
    const next = spaces.map((space) => {
      if (space.id !== spaceId) return space;
      const merged = mergePinnedTaskEntries(space.pinnedTasks ?? [], entries);
      const sameKeys =
        merged.keys.length === (space.pinnedTasks?.length ?? 0) &&
        merged.keys.every((key, index) => key === space.pinnedTasks?.[index]);
      const sameTitles =
        Object.keys(merged.titles).length === Object.keys(space.pinnedTaskTitles ?? {}).length &&
        Object.entries(merged.titles).every(([key, title]) => space.pinnedTaskTitles?.[key] === title);
      if (sameKeys && sameTitles) return space;
      changed = true;
      return {
        ...space,
        ...(merged.keys.length > 0 ? { pinnedTasks: merged.keys } : { pinnedTasks: undefined }),
        ...(Object.keys(merged.titles).length > 0 ? { pinnedTaskTitles: merged.titles } : { pinnedTaskTitles: undefined }),
      };
    });
    if (changed) commit(set, { spaces: next, activeSpaceId });
  },
  movePinnedTask: (spaceId, key, offset) => {
    const { spaces, activeSpaceId } = get();
    commit(set, {
      spaces: spaces.map((space) =>
        space.id === spaceId && space.pinnedTasks
          ? { ...space, pinnedTasks: moveSpaceEntry(space.pinnedTasks, key, offset) }
          : space,
      ),
      activeSpaceId,
    });
  },
  restorePinnedTask: (spaceId, key, index, title) => {
    const { spaces, activeSpaceId } = get();
    const cleanTitle = title.trim().slice(0, 120);
    commit(set, {
      spaces: spaces.map((space) =>
        space.id === spaceId
          ? {
              ...space,
              pinnedTasks: restorePinnedTaskKey(space.pinnedTasks ?? [], key, index),
              ...(cleanTitle ? { pinnedTaskTitles: { ...space.pinnedTaskTitles, [key]: cleanTitle } } : {}),
            }
          : space,
      ),
      activeSpaceId,
    });
  },
}));
