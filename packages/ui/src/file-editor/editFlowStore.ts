// Cross-file edit tracking (specs/editor-edit-flow.md, "Ownership and event order"): the single owner,
// in this window, of the files the user edited by hand in each workspace and of the last next-steps
// synthesis. Renderer memory only; keyed by `workspaceIdentity?.trim() || workspacePath`.
import { create } from "zustand";
import type { IEditorCompletionService } from "@orvlet/services";
import {
  EDIT_FLOW_MAX_FILES,
  EDIT_FLOW_MAX_TRACKED_FILE_BYTES,
  EDIT_FLOW_MAX_TRACKED_WORKSPACES,
  isSecretFilePath,
  type EditFlowStep,
} from "@orvlet/shared";

export interface TrackedFileEdit {
  /** Absolute path, for opening the file. */
  path: string;
  /** Relative to the project folder, "/" separators. */
  relativePath: string;
  /** The text before the first tracked save. */
  base: string;
  /** The latest saved text. */
  latest: string;
  savedAt: number;
  /** Any of its text since the base was typed by a sharing-session guest (specs/editor-edit-flow.md). */
  guest?: boolean;
}

export type EditFlowSynthesis =
  | { revision: number; requestId: string; status: "running" }
  | { revision: number; requestId: string; status: "ready"; intent: string; steps: EditFlowStep[]; sent?: boolean }
  | { revision: number; requestId: string; status: "empty" | "error"; message: string };

export interface WorkspaceEdits {
  /** Oldest first. */
  files: TrackedFileEdit[];
  revision: number;
  synthesis: EditFlowSynthesis | null;
  /** The last revision an automatic synthesis was started for. */
  autoRevision: number;
}

const EMPTY: WorkspaceEdits = { files: [], revision: 0, synthesis: null, autoRevision: 0 };

const utf8Length = (text: string): number => new TextEncoder().encode(text).length;

/** Pure: the workspace's tracked files after one save (specs/editor-edit-flow.md, "Tracking"). */
export function recordTrackedEdit(
  entry: WorkspaceEdits,
  input: { path: string; relativePath: string; previous: string; saved: string; now: number; guest?: boolean },
): WorkspaceEdits {
  if (utf8Length(input.previous) > EDIT_FLOW_MAX_TRACKED_FILE_BYTES || utf8Length(input.saved) > EDIT_FLOW_MAX_TRACKED_FILE_BYTES) return entry;
  const existing = entry.files.find((file) => file.path === input.path);
  const others = entry.files.filter((file) => file.path !== input.path);
  const base = existing?.base ?? input.previous;
  let files = others;
  const guest = Boolean(existing?.guest || input.guest);
  if (base !== input.saved) files = [...others, { path: input.path, relativePath: input.relativePath, base, latest: input.saved, savedAt: input.now, ...(guest ? { guest } : {}) }];
  if (files.length > EDIT_FLOW_MAX_FILES) files = files.slice(files.length - EDIT_FLOW_MAX_FILES);
  if (!existing && base === input.saved) return entry;
  return { ...entry, files, revision: entry.revision + 1 };
}

/** Pure: whether a synthesis starts by itself (specs/editor-edit-flow.md, "Automatic synthesis"). */
export function shouldAutoSynthesize(input: {
  aiCompletions: boolean;
  /** The model is local, or the user allowed its provider for completions. */
  allowed: boolean;
  entry: WorkspaceEdits;
}): boolean {
  const { entry } = input;
  return (
    input.aiCompletions &&
    input.allowed &&
    // Guest-typed text never starts a synthesis by itself.
    !entry.files.some((file) => file.guest) &&
    entry.files.length >= 2 &&
    entry.autoRevision < entry.revision &&
    (entry.synthesis === null || entry.synthesis.revision < entry.revision)
  );
}

interface EditFlowState {
  workspaces: Record<string, WorkspaceEdits>;
  record(workspaceKey: string, input: { path: string; relativePath: string; previous: string; saved: string; guest?: boolean }): void;
  /** Marks a synthesis for the current revision as running; false when one already is (or is done). */
  begin(workspaceKey: string, requestId: string, auto: boolean): number | null;
  /** Stores the answer for `revision` unless the workspace moved on. */
  finish(workspaceKey: string, result: EditFlowSynthesis): boolean;
  markSent(workspaceKey: string, requestId: string): void;
  clear(workspaceKey: string): void;
  /** Drops every workspace not in `openKeys` (the window's open project tabs). */
  retain(openKeys: ReadonlySet<string>): void;
}

/** Pure: at most `EDIT_FLOW_MAX_TRACKED_WORKSPACES`, dropping the one whose last save is oldest. */
export function boundTrackedWorkspaces(workspaces: Record<string, WorkspaceEdits>, keep: string): Record<string, WorkspaceEdits> {
  const keys = Object.keys(workspaces);
  if (keys.length <= EDIT_FLOW_MAX_TRACKED_WORKSPACES) return workspaces;
  const lastSave = (key: string) => Math.max(0, ...(workspaces[key]?.files.map((file) => file.savedAt) ?? [0]));
  const drop = keys
    .filter((key) => key !== keep)
    .sort((left, right) => lastSave(left) - lastSave(right))
    .slice(0, keys.length - EDIT_FLOW_MAX_TRACKED_WORKSPACES);
  const next = { ...workspaces };
  for (const key of drop) delete next[key];
  return next;
}

export const useEditFlowStore = create<EditFlowState>((set, get) => ({
  workspaces: {},
  record(workspaceKey, input) {
    const entry = get().workspaces[workspaceKey] ?? EMPTY;
    const next = recordTrackedEdit(entry, { ...input, now: Date.now() });
    if (next !== entry) set((state) => ({ workspaces: boundTrackedWorkspaces({ ...state.workspaces, [workspaceKey]: next }, workspaceKey) }));
  },
  retain(openKeys) {
    const current = get().workspaces;
    const kept = Object.fromEntries(Object.entries(current).filter(([key]) => openKeys.has(key)));
    if (Object.keys(kept).length !== Object.keys(current).length) set({ workspaces: kept });
  },
  begin(workspaceKey, requestId, auto) {
    const entry = get().workspaces[workspaceKey];
    if (!entry || entry.files.length === 0) return null;
    const current = entry.synthesis;
    if (current && current.revision === entry.revision && (current.status === "running" || current.status === "ready")) return null;
    set((state) => ({
      workspaces: {
        ...state.workspaces,
        [workspaceKey]: {
          ...entry,
          synthesis: { revision: entry.revision, requestId, status: "running" },
          ...(auto ? { autoRevision: entry.revision } : {}),
        },
      },
    }));
    return entry.revision;
  },
  finish(workspaceKey, result) {
    const entry = get().workspaces[workspaceKey];
    if (!entry || entry.revision !== result.revision || entry.synthesis?.requestId !== result.requestId) return false;
    set((state) => ({ workspaces: { ...state.workspaces, [workspaceKey]: { ...entry, synthesis: result } } }));
    return true;
  },
  markSent(workspaceKey, requestId) {
    const entry = get().workspaces[workspaceKey];
    const synthesis = entry?.synthesis;
    if (!entry || synthesis?.status !== "ready" || synthesis.requestId !== requestId) return;
    set((state) => ({ workspaces: { ...state.workspaces, [workspaceKey]: { ...entry, synthesis: { ...synthesis, sent: true } } } }));
  },
  clear(workspaceKey) {
    if (!get().workspaces[workspaceKey]) return;
    set((state) => {
      const workspaces = { ...state.workspaces };
      delete workspaces[workspaceKey];
      return { workspaces };
    });
  },
}));

/** Checks of one workspace run one after another, so saves are recorded in order. */
const checkChains = new Map<string, Promise<void>>();

/**
 * Records one save after the Local Host accepted the file (specs/editor-edit-flow.md, "Files that
 * are never tracked"): never a path with a secret name, and only under the relative path of its real
 * path inside the project's real root. Resolves to whether the save was recorded.
 */
export function recordCheckedEdit(input: {
  service: Pick<IEditorCompletionService, "checkEditFlowPaths">;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  path: string;
  previous: string;
  saved: string;
  /** The save includes text a sharing-session guest typed. */
  guest?: boolean;
  /** If the editor/file changed while the Host checked the path, discard the stale observation. */
  isCurrent?: () => boolean;
}): Promise<boolean> {
  if (isSecretFilePath(input.path)) return Promise.resolve(false);
  let recorded = false;
  const previousChain = checkChains.get(input.workspaceKey) ?? Promise.resolve();
  const next = previousChain.then(async () => {
    if (input.isCurrent && !input.isCurrent()) return;
    const result = await input.service
      .checkEditFlowPaths({
        workspacePath: input.workspacePath,
        ...(input.workspaceIdentity ? { workspaceIdentity: input.workspaceIdentity } : {}),
        paths: [input.path],
      })
      .catch(() => null);
    const accepted = result?.accepted.find((entry) => entry.path === input.path);
    if (
      !accepted ||
      isSecretFilePath(accepted.relativePath) ||
      (input.isCurrent && !input.isCurrent())
    )
      return;
    useEditFlowStore.getState().record(input.workspaceKey, {
      path: input.path,
      relativePath: accepted.relativePath,
      previous: input.previous,
      saved: input.saved,
      ...(input.guest ? { guest: true } : {}),
    });
    recorded = true;
  });
  checkChains.set(input.workspaceKey, next);
  return next.then(() => {
    if (checkChains.get(input.workspaceKey) === next) checkChains.delete(input.workspaceKey);
    return recorded;
  });
}
