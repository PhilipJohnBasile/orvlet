/* oxlint-disable eslint(max-lines) */
/**
 * Tab store: multi-tab page state management.
 *
 * Each window has its own tab store (not shared across windows).
 * Tab page state is persisted via settingService (see useTabPersistence).
 */
import { create } from "zustand";
import {
  createUuid,
  type RemoteTarget,
  type TabId,
  type TabState,
  type WorkspacePurpose,
} from "@orvlet/shared";
import {
  persistWorkspaceExpandedPreference,
  readWorkspaceExpansionState,
  resolveExpandedWorkspacePaths,
  type WorkspaceExpansionState,
} from "@/lib/workspaceExpansionPreference.js";
import { isSameWorkspaceTab } from "@/store/tabWorkspaceIdentity.js";

export const SETTINGS_TAB_ID = "__settings__" satisfies TabId;

export type WorkspaceAvailability = "available" | "unavailable-local-directory";

export interface SettingsTabState {
  id: typeof SETTINGS_TAB_ID;
  kind: "settings";
  label: "settings";
}

export interface WorkspaceTabState extends TabState {
  kind: "workspace";
  /** Initial one-time test result; unstable, not rechecked during operation. */
  availability?: WorkspaceAvailability;
  remoteSessionId?: string;
  remoteTarget?: RemoteTarget;
  remoteHistoryId?: string;
  workspaceIdentity?: string;
  localWorkspacePath?: string;
  workspacePurpose?: WorkspacePurpose;
}

export interface WorkspaceTabOptions {
  availability?: WorkspaceAvailability;
  remoteSessionId?: string;
  remoteTarget?: RemoteTarget;
  remoteHistoryId?: string;
  workspaceIdentity?: string;
  localWorkspacePath?: string;
  workspacePurpose?: WorkspacePurpose;
}

export interface RestorableWorkspaceTab {
  workspacePath: string;
  availability?: WorkspaceAvailability;
  remoteSessionId?: string;
  remoteTarget?: RemoteTarget;
  workspaceIdentity?: string;
  localWorkspacePath?: string;
  workspacePurpose?: WorkspacePurpose;
}

export type WindowTabState = WorkspaceTabState | SettingsTabState;

export function isWorkspaceTab(tab: WindowTabState): tab is WorkspaceTabState {
  return tab.kind === "workspace";
}

export function isWorkspaceTabReadOnly(tab: WindowTabState): tab is WorkspaceTabState & {
  availability: "unavailable-local-directory";
} {
  return isWorkspaceTab(tab) && tab.availability === "unavailable-local-directory";
}

export function isWorkspaceReadOnly(
  state: Pick<TabStoreState, "tabs">,
  workspacePath: string,
  workspaceIdentity?: string,
): boolean {
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  return state.tabs.some(
    (tab) =>
      isWorkspaceTabReadOnly(tab) &&
      (tab.workspaceIdentity?.trim() || tab.workspacePath) === workspaceKey,
  );
}

/**
 * The workspace tab of an open-task request, routed by workspace identity
 * (`workspaceIdentity?.trim() || workspacePath`) and remote session. A path alone never selects a
 * remote tab (specs/dots.md, Activity Open).
 */
export function findWorkspaceTabForOpenRequest(
  state: Pick<TabStoreState, "tabs">,
  request: { workspacePath: string; workspaceIdentity?: string; remoteSessionId?: string },
): WorkspaceTabState | undefined {
  const requestKey = request.workspaceIdentity?.trim() || request.workspacePath;
  return state.tabs.find(
    (tab): tab is WorkspaceTabState =>
      isWorkspaceTab(tab) &&
      (tab.workspaceIdentity?.trim() || tab.workspacePath) === requestKey &&
      (request.remoteSessionId
        ? tab.remoteSessionId === request.remoteSessionId
        : !tab.remoteSessionId),
  );
}

export function isSettingsTab(tab: WindowTabState): tab is SettingsTabState {
  return tab.kind === "settings";
}

// ============================================================================
// State Definition
// ============================================================================

export interface TabStoreState {
  /** All open tab pages in the current window (regular) */
  tabs: WindowTabState[];
  /** Currently activated tag pages ID, null No activation labels */
  activeTabId: TabId | null;
  /** Current or recent activation workspace path */
  activeWorkspacePath: string | null;
  /** Current or recent activation workspace identity (Distance from the road) */
  activeWorkspaceIdentity: string | null;
  /**
   * The project whose row the sidebar last showed as current (specs/sidebar-organization.md,
   * "New task"); the global New task falls back to it when the active workspace is No project.
   * Kept when No project becomes active, cleared only by another project or a closed project.
   */
  lastActiveProjectWorkspacePath: string | null;
  lastActiveProjectWorkspaceIdentity: string | null;
  /** The left side bar has been opened workspace The road to gathering */
  expandedWorkspacePaths: Set<string>;
  /** Add new tag page, return new tab of ID */
  addTab: (workspacePath: string, options?: WorkspaceTabOptions) => TabId;
  /** to ensure workspace appears in the task area data source, but does not take away the current focus */
  ensureWorkspaceTab: (workspacePath: string, options?: WorkspaceTabOptions) => TabId;
  /** Closing the label page */
  closeTab: (tabId: TabId) => void;
  /** Activate the specified tag page */
  activateTab: (tabId: TabId) => void;
  /** The order: will be fromIndex The location tab Moving to toIndex */
  reorderTabs: (fromIndex: number, toIndex: number) => void;
  /** Only by workspace Sub-series rearranges, retain set-up pages etc workspace tab Location of the locations */
  reorderWorkspaceTabs: (fromIndex: number, toIndex: number) => void;
  /** Open the setup tag page (only in the window) */
  openSettingsTab: () => void;
  /** through workspace The route is activated tab (through the window focus Return to whether you have found */
  /** `remoteSessionId`, when given, must match the tab's remote session (a remote task's own connection). */
  activateTabByPath: (
    path: string,
    options?: { workspaceIdentity?: string; remoteSessionId?: string },
  ) => boolean;
  /** Change workspace The opening/The recovery */
  toggleWorkspaceExpanded: (path: string) => void;
  /** Start all the current task area workspace */
  expandAllWorkspaceTabs: (paths: string[]) => void;
  /** Take all of the current task area workspace */
  collapseAllWorkspaceTabs: (paths: string[]) => void;
  /**
   * A local workspace whose folder came back (a repaired worktree checkout, specs/worktrees.md):
   * its tabs are no longer read-only as an unavailable local directory.
   */
  markLocalWorkspaceAvailable: (workspacePath: string) => void;
  /**
   * Turn into project (specs/turn-into-project.md): the local "No project" tab for this folder
   * becomes a project tab in place. Its tasks keep their workspace path, so they move with it.
   * Returns false when no such tab exists.
   */
  promoteConversationWorkspace: (workspacePath: string) => boolean;
  /** Batch recovery tab (persistence data restored at startup) */
  restoreTabs: (tabs: Array<string | RestorableWorkspaceTab>, activeIndex: number) => void;
  /** Complete the permanent tag page after the start of the first week; keep the current active identity and the user added new tag pages during this period. */
  completeTabRestore: (tabs: Array<string | RestorableWorkspaceTab>) => void;
}

// ============================================================================
// The tool function
// ============================================================================

/** Extract the name of the folder from the route as a label display name */
function labelFromPath(path: string): string {
  // compatible Windows The reverse leaf and Unix is sliding
  const segments = path.replace(/\\/g, "/").split("/").filter(Boolean);
  return segments[segments.length - 1] ?? path;
}

function createWorkspaceTab(
  workspacePath: string,
  options?: WorkspaceTabOptions,
): WorkspaceTabState {
  return {
    id: createUuid(),
    kind: "workspace",
    workspacePath,
    label: labelFromPath(workspacePath),
    availability: options?.availability,
    remoteSessionId: options?.remoteSessionId,
    remoteTarget: options?.remoteTarget,
    workspaceIdentity: options?.workspaceIdentity,
    localWorkspacePath: options?.localWorkspacePath,
    workspacePurpose: options?.workspacePurpose,
  };
}

function mergeWorkspaceTabOptions(
  tab: WorkspaceTabState,
  options?: WorkspaceTabOptions,
): WorkspaceTabState {
  return {
    ...tab,
    availability: options?.availability ?? tab.availability,
    remoteSessionId: options?.remoteSessionId ?? tab.remoteSessionId,
    remoteTarget: options?.remoteTarget ?? tab.remoteTarget,
    remoteHistoryId: options?.remoteHistoryId ?? tab.remoteHistoryId,
    workspaceIdentity: options?.workspaceIdentity ?? tab.workspaceIdentity,
    localWorkspacePath: options?.localWorkspacePath ?? tab.localWorkspacePath,
    workspacePurpose: options?.workspacePurpose ?? tab.workspacePurpose,
  };
}

function normalizeRestorableWorkspaceTab(
  tab: string | RestorableWorkspaceTab,
): RestorableWorkspaceTab {
  if (typeof tab === "string") {
    return {
      workspacePath: tab,
    };
  }

  return tab;
}

function createSettingsTab(): SettingsTabState {
  return {
    id: SETTINGS_TAB_ID,
    kind: "settings",
    label: "settings",
  };
}

function moveItem<T>(items: readonly T[], fromIndex: number, toIndex: number): T[] {
  const nextItems = [...items];
  const [movedItem] = nextItems.splice(fromIndex, 1);
  if (!movedItem) {
    return nextItems;
  }

  nextItems.splice(toIndex, 0, movedItem);
  return nextItems;
}

function ensureWorkspaceExpanded(
  expandedWorkspacePaths: Set<string>,
  workspacePath: string,
): Set<string> {
  if (expandedWorkspacePaths.has(workspacePath)) {
    return expandedWorkspacePaths;
  }

  const next = new Set(expandedWorkspacePaths);
  next.add(workspacePath);
  return next;
}

function pruneExpandedWorkspace(
  expandedWorkspacePaths: Set<string>,
  workspacePath: string,
): Set<string> {
  if (!expandedWorkspacePaths.has(workspacePath)) {
    return expandedWorkspacePaths;
  }

  const next = new Set(expandedWorkspacePaths);
  next.delete(workspacePath);
  return next;
}

/** The project row a tab represents, or null for the No project (conversation) workspace. */
function projectSelectionOf(
  tab: WorkspaceTabState | null | undefined,
): { workspacePath: string; workspaceIdentity: string | null } | null {
  if (!tab || tab.workspacePurpose === "conversation") return null;
  return {
    workspacePath: tab.workspacePath,
    workspaceIdentity: tab.workspaceIdentity ?? null,
  };
}

function firstProjectSelection(
  tabs: readonly WindowTabState[],
): { workspacePath: string; workspaceIdentity: string | null } | null {
  for (const tab of tabs) {
    if (!isWorkspaceTab(tab)) continue;
    const selection = projectSelectionOf(tab);
    if (selection) return selection;
  }
  return null;
}

// ============================================================================
// Store create
// ============================================================================

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

export function createTabStore(storage: StorageLike | null | undefined = undefined) {
  return create<TabStoreState>()((set, get) => ({
    tabs: [],
    activeTabId: null,
    activeWorkspacePath: null,
    activeWorkspaceIdentity: null,
    lastActiveProjectWorkspacePath: null,
    lastActiveProjectWorkspaceIdentity: null,
    expandedWorkspacePaths: new Set<string>(),

    addTab: (workspacePath: string, options) => {
      // Repeated before tab Only by workspacePath + history/session a judgment,
      // different routes (for example, 10.0.0.1:/home/dev and 10.0.0.2:/home/dev)It will be considered one tab.
      // Priority here workspaceIdentity (authority + canonicalPath)Compatible, the path is only the final end.
      const existing = get().tabs.find(
        (tab): tab is WorkspaceTabState =>
          isWorkspaceTab(tab) && isSameWorkspaceTab(tab, workspacePath, options),
      );
      if (existing) {
        persistWorkspaceExpandedPreference(existing.workspacePath, true, storage);
        const project = projectSelectionOf(existing);
        set((state) => ({
          // remote workspace Hand-to-hand reboot will go again after success addTab,
          // The fate has already existed here tab Just activate, not add new remoteSessionId The data is written back to the old tab.
          // Results UI Continue to read.” remoteSessionId The old state has not yet been updated
          // reconnect The button will always appear, as if it was not connected yet tab Synchronizes the remote session field.
          tabs: state.tabs.map((tab) =>
            tab.id !== existing.id || !isWorkspaceTab(tab)
              ? tab
              : mergeWorkspaceTabOptions(tab, options),
          ),
          activeTabId: existing.id,
          activeWorkspacePath: existing.workspacePath,
          // The Settings plugin management page should continue at the same offset when clicked from a workspace with the "Active recently" identity.
          // Only the route is kept, and it is cut settings tab after identity It will be lost, resulting in the distant isolation of the route.
          activeWorkspaceIdentity: options?.workspaceIdentity ?? existing.workspaceIdentity ?? null,
          lastActiveProjectWorkspacePath:
            project?.workspacePath ?? state.lastActiveProjectWorkspacePath,
          lastActiveProjectWorkspaceIdentity:
            project?.workspaceIdentity ?? state.lastActiveProjectWorkspaceIdentity,
          expandedWorkspacePaths: ensureWorkspaceExpanded(
            state.expandedWorkspacePaths,
            existing.workspacePath,
          ),
        }));
        return existing.id;
      }

      const tab = createWorkspaceTab(workspacePath, options);
      const project = projectSelectionOf(tab);
      persistWorkspaceExpandedPreference(workspacePath, true, storage);
      set((state) => ({
        // The left side workspace The list now supports manual ordering, but the new open item is still defaultly added to the bottom,
        // When new projects are opened one after another, the workspace is always found at the bottom on update, which is inconsistent with the sidebar navigation's rule of "the latest rises to the top".
        // This is changing the new workspace Insert the front to let the newly opened item appear directly at the top of the list.
        tabs: [tab, ...state.tabs],
        activeTabId: tab.id,
        activeWorkspacePath: workspacePath,
        activeWorkspaceIdentity: tab.workspaceIdentity ?? null,
        lastActiveProjectWorkspacePath:
          project?.workspacePath ?? state.lastActiveProjectWorkspacePath,
        lastActiveProjectWorkspaceIdentity:
          project?.workspaceIdentity ?? state.lastActiveProjectWorkspaceIdentity,
        expandedWorkspacePaths: ensureWorkspaceExpanded(
          state.expandedWorkspacePaths,
          workspacePath,
        ),
      }));
      return tab.id;
    },

    ensureWorkspaceTab: (workspacePath: string, options) => {
      const existing = get().tabs.find(
        (tab): tab is WorkspaceTabState =>
          isWorkspaceTab(tab) && isSameWorkspaceTab(tab, workspacePath, options),
      );
      if (existing) {
        persistWorkspaceExpandedPreference(existing.workspacePath, true, storage);
        set((state) => ({
          tabs: state.tabs.map((tab) =>
            tab.id !== existing.id || !isWorkspaceTab(tab)
              ? tab
              : mergeWorkspaceTabOptions(tab, options),
          ),
          expandedWorkspacePaths: ensureWorkspaceExpanded(
            state.expandedWorkspacePaths,
            existing.workspacePath,
          ),
        }));
        return existing.id;
      }

      const tab = createWorkspaceTab(workspacePath, options);
      persistWorkspaceExpandedPreference(workspacePath, true, storage);
      set((state) => ({
        // A Claude History import may write the task into a workspace that "was never actually opened in a window".
        // The task area is only workspace tabs; If here only bump task-list version without supplementing tab,
        // Although the new task has been sustained successfully, there is still no matching group rendering in the side bar. Here adds a only guaranteed visible entrance,
        // Allow the goal workspace Enter the data source in the task zone, not interrupting the user’s current viewing tab / settings The above.
        tabs: [tab, ...state.tabs],
        expandedWorkspacePaths: ensureWorkspaceExpanded(
          state.expandedWorkspacePaths,
          workspacePath,
        ),
      }));
      return tab.id;
    },

    closeTab: (tabId: TabId) => {
      const stateBefore = get();
      const { tabs, activeTabId } = stateBefore;
      const index = tabs.findIndex((t) => t.id === tabId);
      if (index === -1) {
        return;
      }

      const closingTab = tabs[index] ?? null;
      const newTabs = tabs.filter((t) => t.id !== tabId);

      // If it is closed, it is activated tab, We need to switch to neighbors tab
      let newActiveTabId = activeTabId;
      if (activeTabId === tabId) {
        if (newTabs.length === 0) {
          newActiveTabId = null;
        } else {
          // Priority to the right side tab, If the last one is activated on the left
          const newIndex = Math.min(index, newTabs.length - 1);
          newActiveTabId = newTabs[newIndex]!.id;
        }
      }

      const nextWorkspaceTab = newTabs.find((tab) => tab.id === newActiveTabId);
      const fallbackWorkspacePath = (() => {
        if (nextWorkspaceTab && isWorkspaceTab(nextWorkspaceTab)) {
          return nextWorkspaceTab.workspacePath;
        }

        if (closingTab && isWorkspaceTab(closingTab)) {
          const replacementWorkspace = newTabs.find(isWorkspaceTab);
          return replacementWorkspace?.workspacePath ?? null;
        }

        return stateBefore.activeWorkspacePath;
      })();
      const fallbackWorkspaceIdentity = (() => {
        if (nextWorkspaceTab && isWorkspaceTab(nextWorkspaceTab)) {
          return nextWorkspaceTab.workspaceIdentity ?? null;
        }

        if (closingTab && isWorkspaceTab(closingTab)) {
          const replacementWorkspace = newTabs.find(isWorkspaceTab);
          return replacementWorkspace?.workspaceIdentity ?? null;
        }

        return stateBefore.activeWorkspaceIdentity;
      })();

      const nextState = {
        tabs: newTabs,
        activeTabId: newActiveTabId,
        activeWorkspacePath: fallbackWorkspacePath,
        activeWorkspaceIdentity: fallbackWorkspaceIdentity,
        expandedWorkspacePaths: (() => {
          const prunedExpandedWorkspacePaths =
            closingTab && isWorkspaceTab(closingTab)
              ? pruneExpandedWorkspace(stateBefore.expandedWorkspacePaths, closingTab.workspacePath)
              : stateBefore.expandedWorkspacePaths;

          // Closed at present workspace After that, the main content will be automatically cut to the neighborhood tab.
          // When the front side bar puts the opening position in the local state of the component, it will workspacePath After the change, the replacement item is opened
          // Now that the store manages the change, this box moves along with it; otherwise, "at the moment a tab is closed" it would be left in an activated but overlapping workspace.
          return fallbackWorkspacePath
            ? ensureWorkspaceExpanded(prunedExpandedWorkspacePaths, fallbackWorkspacePath)
            : prunedExpandedWorkspacePaths;
        })(),
      };

      if (fallbackWorkspacePath) {
        persistWorkspaceExpandedPreference(fallbackWorkspacePath, true, storage);
      }

      set(nextState);
    },

    activateTab: (tabId: TabId) => {
      const stateBefore = get();
      const tab = stateBefore.tabs.find((t) => t.id === tabId);
      if (!tab) {
        return;
      }

      const project = projectSelectionOf(isWorkspaceTab(tab) ? tab : null);
      const nextState = {
        activeTabId: tabId,
        activeWorkspacePath: isWorkspaceTab(tab)
          ? tab.workspacePath
          : stateBefore.activeWorkspacePath,
        activeWorkspaceIdentity: isWorkspaceTab(tab)
          ? (tab.workspaceIdentity ?? null)
          : stateBefore.activeWorkspaceIdentity,
        ...(project
          ? {
              lastActiveProjectWorkspacePath: project.workspacePath,
              lastActiveProjectWorkspaceIdentity: project.workspaceIdentity,
            }
          : {}),
        expandedWorkspacePaths: isWorkspaceTab(tab)
          ? ensureWorkspaceExpanded(stateBefore.expandedWorkspacePaths, tab.workspacePath)
          : stateBefore.expandedWorkspacePaths,
      };

      if (isWorkspaceTab(tab)) {
        persistWorkspaceExpandedPreference(tab.workspacePath, true, storage);
      }

      set(nextState);
    },

    reorderTabs: (fromIndex: number, toIndex: number) => {
      set((state) => {
        if (
          fromIndex < 0 ||
          toIndex < 0 ||
          fromIndex >= state.tabs.length ||
          toIndex >= state.tabs.length ||
          fromIndex === toIndex
        ) {
          return state;
        }

        const newTabs = moveItem(state.tabs, fromIndex, toIndex);
        return { tabs: newTabs };
      });
    },

    reorderWorkspaceTabs: (fromIndex: number, toIndex: number) => {
      set((state) => {
        const workspaceTabs = state.tabs.filter(isWorkspaceTab);
        if (
          fromIndex < 0 ||
          toIndex < 0 ||
          fromIndex >= workspaceTabs.length ||
          toIndex >= workspaceTabs.length ||
          fromIndex === toIndex
        ) {
          return state;
        }

        const reorderedWorkspaceTabs = moveItem(workspaceTabs, fromIndex, toIndex);
        let workspaceIndex = 0;
        const newTabs = state.tabs.map((tab) => {
          if (!isWorkspaceTab(tab)) {
            return tab;
          }

          return reorderedWorkspaceTabs[workspaceIndex++] ?? tab;
        });

        return { tabs: newTabs };
      });
    },

    openSettingsTab: () => {
      const existing = get().tabs.find(isSettingsTab);
      if (existing) {
        set({ activeTabId: existing.id });
        return;
      }

      const settingsTab = createSettingsTab();
      set((state) => ({
        tabs: [...state.tabs, settingsTab],
        activeTabId: settingsTab.id,
      }));
    },

    toggleWorkspaceExpanded: (path: string) => {
      set((state) => {
        const expandedWorkspacePaths = new Set(state.expandedWorkspacePaths);
        const nextExpanded = !expandedWorkspacePaths.has(path);
        if (expandedWorkspacePaths.has(path)) {
          expandedWorkspacePaths.delete(path);
        } else {
          expandedWorkspacePaths.add(path);
        }

        persistWorkspaceExpandedPreference(path, nextExpanded, storage);

        return { expandedWorkspacePaths };
      });
    },

    expandAllWorkspaceTabs: (paths: string[]) => {
      set((state) => {
        const expandedWorkspacePaths = new Set(state.expandedWorkspacePaths);
        for (const path of paths) {
          expandedWorkspacePaths.add(path);
          persistWorkspaceExpandedPreference(path, true, storage);
        }
        return { expandedWorkspacePaths };
      });
    },

    collapseAllWorkspaceTabs: (paths: string[]) => {
      set((state) => {
        const expandedWorkspacePaths = new Set(state.expandedWorkspacePaths);
        for (const path of paths) {
          expandedWorkspacePaths.delete(path);
          persistWorkspaceExpandedPreference(path, false, storage);
        }
        return { expandedWorkspacePaths };
      });
    },

    markLocalWorkspaceAvailable: (workspacePath: string) => {
      set((state) => {
        let changed = false;
        const tabs = state.tabs.map((tab) => {
          if (!isWorkspaceTabReadOnly(tab) || tab.workspaceIdentity?.trim() || tab.workspacePath !== workspacePath) return tab;
          changed = true;
          const { availability: _availability, ...available } = tab;
          return available;
        });
        return changed ? { tabs } : state;
      });
    },

    promoteConversationWorkspace: (workspacePath: string) => {
      let promoted = false;
      set((state) => {
        const tabs = state.tabs.map((tab) => {
          if (
            !isWorkspaceTab(tab) ||
            tab.workspacePurpose !== "conversation" ||
            tab.workspaceIdentity?.trim() ||
            tab.workspacePath !== workspacePath
          ) {
            return tab;
          }
          promoted = true;
          return { ...tab, workspacePurpose: "project" as const };
        });
        if (!promoted) return state;
        const active = tabs.find((tab) => tab.id === state.activeTabId);
        const project = active && isWorkspaceTab(active) ? projectSelectionOf(active) : null;
        return {
          tabs,
          ...(project
            ? {
                lastActiveProjectWorkspacePath: project.workspacePath,
                lastActiveProjectWorkspaceIdentity: project.workspaceIdentity,
              }
            : {}),
        };
      });
      return promoted;
    },

    activateTabByPath: (path: string, options) => {
      const stateBefore = get();
      // Identity is workspaceIdentity?.trim() || workspacePath: a path alone names the local
      // workspace, never a same-path remote tab (specs/editor-workspace.md, Ownership). An
      // explicit remoteSessionId is its own remote selector when no identity is given.
      const explicitIdentity = options?.workspaceIdentity?.trim();
      const requestedIdentity = explicitIdentity || path;
      const tab = stateBefore.tabs.find((currentTab): currentTab is WorkspaceTabState => {
        if (!isWorkspaceTab(currentTab) || currentTab.workspacePath !== path) {
          return false;
        }
        const tabIdentity = currentTab.workspaceIdentity?.trim() || currentTab.workspacePath;
        if (options?.remoteSessionId) {
          return currentTab.remoteSessionId === options.remoteSessionId
            && (!explicitIdentity || tabIdentity === explicitIdentity);
        }
        if (tabIdentity !== requestedIdentity) {
          return false;
        }
        // A local request must not land on a tab carrying a remote session/target even if
        // that tab's stored identity is missing; an explicit remote identity may.
        return explicitIdentity && explicitIdentity !== path
          ? true
          : !currentTab.remoteSessionId && !currentTab.remoteTarget;
      });
      if (!tab) {
        return false;
      }

      const project = projectSelectionOf(tab);
      const nextState = {
        activeTabId: tab.id,
        activeWorkspacePath: path,
        activeWorkspaceIdentity: tab.workspaceIdentity ?? null,
        ...(project
          ? {
              lastActiveProjectWorkspacePath: project.workspacePath,
              lastActiveProjectWorkspaceIdentity: project.workspaceIdentity,
            }
          : {}),
        expandedWorkspacePaths: ensureWorkspaceExpanded(stateBefore.expandedWorkspacePaths, path),
      };

      persistWorkspaceExpandedPreference(path, true, storage);

      set(nextState);
      return true;
    },

    restoreTabs: (tabsInput, activeIndex: number) => {
      if (tabsInput.length === 0) return;
      const tabs = tabsInput.map((tab) => {
        const normalized = normalizeRestorableWorkspaceTab(tab);
        return createWorkspaceTab(normalized.workspacePath, {
          remoteSessionId: normalized.remoteSessionId,
          remoteTarget: normalized.remoteTarget,
          workspaceIdentity: normalized.workspaceIdentity,
          workspacePurpose: normalized.workspacePurpose,
          availability: normalized.availability,
        });
      });
      const safeIndex = Math.min(Math.max(activeIndex, 0), tabs.length - 1);
      const activeWorkspaceTab = tabs[safeIndex];
      if (!activeWorkspaceTab || !isWorkspaceTab(activeWorkspaceTab)) {
        return;
      }
      const expansionState: WorkspaceExpansionState = readWorkspaceExpansionState(storage);
      const project = projectSelectionOf(activeWorkspaceTab) ?? firstProjectSelection(tabs);
      set({
        tabs,
        activeTabId: activeWorkspaceTab.id,
        activeWorkspacePath: activeWorkspaceTab.workspacePath,
        activeWorkspaceIdentity: activeWorkspaceTab.workspaceIdentity ?? null,
        lastActiveProjectWorkspacePath: project?.workspacePath ?? null,
        lastActiveProjectWorkspaceIdentity: project?.workspaceIdentity ?? null,
        expandedWorkspacePaths: resolveExpandedWorkspacePaths(
          tabs.map((tab) => tab.workspacePath),
          expansionState,
        ),
      });
    },

    completeTabRestore: (tabsInput) => {
      if (tabsInput.length === 0) return;
      set((state) => {
        const consumedTabIds = new Set<TabId>();
        const completedTabs = tabsInput.map((tabInput) => {
          const normalized = normalizeRestorableWorkspaceTab(tabInput);
          const options: WorkspaceTabOptions = {
            remoteSessionId: normalized.remoteSessionId,
            remoteTarget: normalized.remoteTarget,
            workspaceIdentity: normalized.workspaceIdentity,
            localWorkspacePath: normalized.localWorkspacePath,
            workspacePurpose: normalized.workspacePurpose,
            availability: normalized.availability,
          };
          const existing = state.tabs.find(
            (tab): tab is WorkspaceTabState =>
              isWorkspaceTab(tab) &&
              !consumedTabIds.has(tab.id) &&
              isSameWorkspaceTab(tab, normalized.workspacePath, options),
          );
          if (existing) {
            consumedTabIds.add(existing.id);
            return mergeWorkspaceTabOptions(existing, options);
          }
          return createWorkspaceTab(normalized.workspacePath, options);
        });
        const extraWorkspaceTabs = state.tabs.filter(
          (tab): tab is WorkspaceTabState => isWorkspaceTab(tab) && !consumedTabIds.has(tab.id),
        );
        const nonWorkspaceTabs = state.tabs.filter((tab) => !isWorkspaceTab(tab));
        const tabs = [...extraWorkspaceTabs, ...completedTabs, ...nonWorkspaceTabs];
        const expansionState = readWorkspaceExpansionState(storage);
        const projectStillOpen = tabs.some(
          (tab) =>
            isWorkspaceTab(tab) &&
            tab.workspacePath === state.lastActiveProjectWorkspacePath &&
            (tab.workspaceIdentity ?? null) === state.lastActiveProjectWorkspaceIdentity,
        );
        const project = projectStillOpen && state.lastActiveProjectWorkspacePath
          ? {
              workspacePath: state.lastActiveProjectWorkspacePath,
              workspaceIdentity: state.lastActiveProjectWorkspaceIdentity,
            }
          : firstProjectSelection(tabs);

        // active-first The second phase is called again restoreTabs, will be reconstructed active tab id,
        // Lack the session view lost identity; Users opened after the first session tab They will also be covered.
        // The integration phase is only missing tab, Keep the current focus and active workspace The project.
        return {
          tabs,
          activeTabId: state.activeTabId,
          activeWorkspacePath: state.activeWorkspacePath,
          activeWorkspaceIdentity: state.activeWorkspaceIdentity,
          lastActiveProjectWorkspacePath: project?.workspacePath ?? null,
          lastActiveProjectWorkspaceIdentity: project?.workspaceIdentity ?? null,
          expandedWorkspacePaths: resolveExpandedWorkspacePaths(
            tabs.filter(isWorkspaceTab).map((tab) => tab.workspacePath),
            expansionState,
          ),
        };
      });
    },
  }));
}

export type TabStore = ReturnType<typeof createTabStore>;
