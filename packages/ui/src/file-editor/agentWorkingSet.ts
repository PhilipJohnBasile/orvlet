// The agent's working set (specs/agent-working-set.md; ledger row 2704): one list of the files the
// agent edited in a workspace, each with the text before and after its edits so the user can Keep
// (mark reviewed) or Undo (revert that file's agent changes) in the editor. Decisions are kept in
// browser storage next to the review marks, so they survive restarting the app. Pure except for the
// storage reads and writes.
import { create } from "zustand";

export const AGENT_WORKING_SET_STORAGE_PREFIX = "orvlet-agent-working-set:";
export const AGENT_WORKING_SET_MAX_FILES = 50;
/** Files larger than this are not offered Undo: their two texts would not fit the storage budget. */
export const AGENT_WORKING_SET_MAX_FILE_BYTES = 256 * 1024;

export type WorkingSetDecision = "kept" | "undone";

export interface WorkingSetFile {
  /** Absolute path. */
  path: string;
  /** Relative to the project folder, "/" separators. */
  relativePath: string;
  /** The file before the agent's first unresolved edit. */
  before: string;
  /** The file as the agent last left it. */
  after: string;
  editedAt: number;
  /** null: waiting for the user. */
  decision: WorkingSetDecision | null;
  decidedAt: number | null;
}

export interface WorkspaceWorkingSet {
  files: Record<string, WorkingSetFile>;
  /** Most recently edited first. */
  order: string[];
}

interface AgentWorkingSetState {
  workspaces: Record<string, WorkspaceWorkingSet>;
  hydrated: Record<string, boolean>;
  /** Reads the workspace's saved decisions once. */
  hydrate(workspaceKey: string): void;
  record(input: { workspaceKey: string; path: string; relativePath: string; before: string; after: string }): void;
  keep(workspaceKey: string, path: string): void;
  markUndone(workspaceKey: string, path: string): void;
  /** Drops one file from the list (the user is done with it). */
  dismiss(workspaceKey: string, path: string): void;
}

function storageFor(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function workingSetStorageKey(workspaceKey: string): string {
  return `${AGENT_WORKING_SET_STORAGE_PREFIX}${workspaceKey}`;
}

function isFile(value: unknown): value is WorkingSetFile {
  if (!value || typeof value !== "object") return false;
  const file = value as Partial<WorkingSetFile>;
  return (
    typeof file.path === "string" &&
    typeof file.relativePath === "string" &&
    typeof file.before === "string" &&
    typeof file.after === "string" &&
    typeof file.editedAt === "number" &&
    (file.decision === null || file.decision === "kept" || file.decision === "undone") &&
    (file.decidedAt === null || typeof file.decidedAt === "number")
  );
}

/** Parses a saved working set; anything malformed is dropped, never partially restored. */
export function parseWorkingSet(raw: string | null): WorkspaceWorkingSet {
  const empty: WorkspaceWorkingSet = { files: {}, order: [] };
  if (!raw) return empty;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return empty;
    const list = (parsed as { files?: unknown }).files;
    if (!Array.isArray(list)) return empty;
    const files: Record<string, WorkingSetFile> = {};
    for (const entry of list.slice(0, AGENT_WORKING_SET_MAX_FILES)) {
      if (!isFile(entry)) continue;
      files[entry.path] = entry;
    }
    const order = Object.values(files)
      .sort((left, right) => right.editedAt - left.editedAt)
      .map((file) => file.path);
    return { files, order };
  } catch {
    return empty;
  }
}

function writeWorkspace(workspaceKey: string, workspace: WorkspaceWorkingSet): void {
  const storage = storageFor();
  if (!storage) return;
  try {
    const list = workspace.order
      .map((path) => workspace.files[path])
      .filter((file): file is WorkingSetFile => Boolean(file))
      .slice(0, AGENT_WORKING_SET_MAX_FILES);
    storage.setItem(workingSetStorageKey(workspaceKey), JSON.stringify({ version: 1, files: list }));
  } catch {
    // Storage unavailable: decisions still apply for this window.
  }
}

const EMPTY: WorkspaceWorkingSet = { files: {}, order: [] };

function withWorkspace(
  state: AgentWorkingSetState,
  workspaceKey: string,
  update: (workspace: WorkspaceWorkingSet) => WorkspaceWorkingSet,
): Pick<AgentWorkingSetState, "workspaces"> {
  const current = state.workspaces[workspaceKey] ?? EMPTY;
  const next = update(current);
  if (next === current) return { workspaces: state.workspaces };
  writeWorkspace(workspaceKey, next);
  return { workspaces: { ...state.workspaces, [workspaceKey]: next } };
}

export const useAgentWorkingSetStore = create<AgentWorkingSetState>()((set, get) => ({
  workspaces: {},
  hydrated: {},
  hydrate(workspaceKey) {
    if (get().hydrated[workspaceKey]) return;
    const saved = parseWorkingSet(storageFor()?.getItem(workingSetStorageKey(workspaceKey)) ?? null);
    set((state) => {
      const memory = state.workspaces[workspaceKey] ?? EMPTY;
      const files = { ...saved.files, ...memory.files };
      const order = [...memory.order, ...saved.order.filter((path) => !memory.files[path])];
      return {
        workspaces: { ...state.workspaces, [workspaceKey]: { files, order } },
        hydrated: { ...state.hydrated, [workspaceKey]: true },
      };
    });
  },
  record(input) {
    const { workspaceKey, path, relativePath, before, after } = input;
    if (before === after) return;
    if (new TextEncoder().encode(before).length > AGENT_WORKING_SET_MAX_FILE_BYTES) return;
    if (new TextEncoder().encode(after).length > AGENT_WORKING_SET_MAX_FILE_BYTES) return;
    // Never overwrite decisions saved by an earlier run before they are read.
    get().hydrate(workspaceKey);
    set((state) =>
      withWorkspace(state, workspaceKey, (workspace) => {
        const existing = workspace.files[path];
        // A later edit of a file the user already reviewed needs a new decision.
        const decision = existing?.decision === "undone" || existing?.decision === "kept" ? null : (existing?.decision ?? null);
        const file: WorkingSetFile = {
          path,
          relativePath,
          // Keep the first before, so Undo always returns to the state before this working set.
          before: existing?.before ?? before,
          after,
          editedAt: Date.now(),
          decision,
          decidedAt: decision ? (existing?.decidedAt ?? null) : null,
        };
        const order = [path, ...workspace.order.filter((item) => item !== path)].slice(0, AGENT_WORKING_SET_MAX_FILES);
        return { files: { ...workspace.files, [path]: file }, order };
      }),
    );
  },
  keep(workspaceKey, path) {
    get().hydrate(workspaceKey);
    set((state) =>
      withWorkspace(state, workspaceKey, (workspace) => {
        const file = workspace.files[path];
        if (!file) return workspace;
        return { ...workspace, files: { ...workspace.files, [path]: { ...file, decision: "kept", decidedAt: Date.now() } } };
      }),
    );
  },
  markUndone(workspaceKey, path) {
    get().hydrate(workspaceKey);
    set((state) =>
      withWorkspace(state, workspaceKey, (workspace) => {
        const file = workspace.files[path];
        if (!file) return workspace;
        return { ...workspace, files: { ...workspace.files, [path]: { ...file, decision: "undone", decidedAt: Date.now() } } };
      }),
    );
  },
  dismiss(workspaceKey, path) {
    get().hydrate(workspaceKey);
    set((state) =>
      withWorkspace(state, workspaceKey, (workspace) => {
        if (!workspace.files[path]) return workspace;
        const files = { ...workspace.files };
        delete files[path];
        return { files, order: workspace.order.filter((item) => item !== path) };
      }),
    );
  },
}));
