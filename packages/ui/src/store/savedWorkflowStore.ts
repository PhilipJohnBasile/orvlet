// Core read cache for saved workflows.
// sharded by workspaceKey; disk remains the only authority (unchanged) 2)—the cache only serves re-rendering within the same page,
// After any change `bypass` is updated (same lesson as skillStore: reusing an in-flight Promise returns the stale scan).
import { create } from "zustand";
import {
  resolveWorkspaceKey,
  type OrvletSavedWorkflowEntry,
  type OrvletSavedWorkflowInvalidEntry,
  type OrvletSavedWorkflowRun,
  type OrvletWorkflowsListResult,
} from "@orvlet/shared";
import type { IOrvletAgentService, OrvletAgentSavedWorkflowTarget } from "@orvlet/services";
import { logger } from "@/logger.js";

/** Page size for paginating runs when computing the "last run"; a project rarely has more active workflows than this. */
const SAVED_WORKFLOW_RUNS_PAGE = 50;

/**
 * Declared so it is emitted: useSavedWorkflowGlobalGroup's return type references it, and tsc -d requires it to be named;
 * knip cannot see this method, hence the public marker.
 * @public
 */
export interface SavedWorkflowWorkspaceState {
  entries: OrvletSavedWorkflowEntry[];
  invalid: OrvletSavedWorkflowInvalidEntry[];
  runs: OrvletSavedWorkflowRun[];
  /** Snapshot directory (local absolute path); the global group watches based on this; null if not uploaded or the list is not returned. */
  dir: string | null;
  loading: boolean;
  loaded: boolean;
  error: string | null;
  /** Error code of the list call (filled in); the global group returns -32602 to distinguish "not supported by the old agent" from other errors. */
  errorCode: number | null;
}

const EMPTY_SAVED_WORKFLOW_STATE: SavedWorkflowWorkspaceState = {
  entries: [],
  invalid: [],
  runs: [],
  dir: null,
  loading: false,
  loaded: false,
  error: null,
  errorCode: null,
};

interface SavedWorkflowStoreState {
  byWorkspaceKey: Record<string, SavedWorkflowWorkspaceState>;
  load: (
    target: OrvletAgentSavedWorkflowTarget,
    agentService: IOrvletAgentService,
    options?: { bypassCache?: boolean },
  ) => Promise<void>;
}

const inFlight = new Map<string, Promise<void>>();

/**
 * Read the cache section key: the global archive (`scope:"global"` and without a workspace)
 * uses the fixed key `"global"`—it spans projects and is a carrier self-selected by services, so it must not be confused with any project's workspaceKey;
 * project archives still go through `resolveWorkspaceKey`.
 */
function savedWorkflowStoreKey(target: OrvletAgentSavedWorkflowTarget): string {
  if (target.scope === "global" && !target.workspacePath) return "global";
  return resolveWorkspaceKey({
    workspacePath: target.workspacePath ?? "",
    ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
  });
}

/** JSON-RPC code taken from a thrown error (ChannelClient preserves error.code); returns null if not obtained. */
function extractErrorCode(error: unknown): number | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "number" ? code : null;
}

async function fetchWorkspace(
  target: OrvletAgentSavedWorkflowTarget,
  agentService: IOrvletAgentService,
): Promise<{ list: OrvletWorkflowsListResult; runs: OrvletSavedWorkflowRun[] }> {
  // The list and run history are parallel; a run history failure does not break the list (visible and manageable in the log center).
  const [list, runs] = await Promise.all([
    agentService.listSavedWorkflows(target),
    agentService
      .listSavedWorkflowRuns({ ...target, limit: SAVED_WORKFLOW_RUNS_PAGE })
      .then((result) => result.runs)
      .catch((error: unknown) => {
        logger.warn("[savedWorkflowStore] Remove the history of failure, processing without recording", {
          error: error instanceof Error ? error.message : String(error),
        });
        return [] as OrvletSavedWorkflowRun[];
      }),
  ]);
  return { list, runs };
}

export const useSavedWorkflowStore = create<SavedWorkflowStoreState>((set) => ({
  byWorkspaceKey: {},
  async load(target, agentService, options = {}) {
    const key = savedWorkflowStoreKey(target);
    if (!options.bypassCache) {
      const current = inFlight.get(key);
      if (current) return current;
    }
    set((state) => ({
      byWorkspaceKey: {
        ...state.byWorkspaceKey,
        [key]: { ...(state.byWorkspaceKey[key] ?? EMPTY_SAVED_WORKFLOW_STATE), loading: true },
      },
    }));
    const request = fetchWorkspace(target, agentService)
      .then(({ list, runs }) => {
        set((state) => ({
          byWorkspaceKey: {
            ...state.byWorkspaceKey,
            [key]: {
              entries: list.workflows,
              invalid: list.invalid,
              runs,
              dir: list.dir,
              loading: false,
              loaded: true,
              error: null,
              errorCode: null,
            },
          },
        }));
      })
      .catch((error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[savedWorkflowStore] Recover Saved Workflow Failure", { error: message });
        set((state) => ({
          byWorkspaceKey: {
            ...state.byWorkspaceKey,
            [key]: {
              ...(state.byWorkspaceKey[key] ?? EMPTY_SAVED_WORKFLOW_STATE),
              loading: false,
              loaded: true,
              error: message,
              errorCode: extractErrorCode(error),
            },
          },
        }));
      })
      .finally(() => {
        if (inFlight.get(key) === request) inFlight.delete(key);
      });
    inFlight.set(key, request);
    return request;
  },
}));

export function selectSavedWorkflowState(
  state: SavedWorkflowStoreState,
  target: OrvletAgentSavedWorkflowTarget | null,
): SavedWorkflowWorkspaceState {
  if (!target) return EMPTY_SAVED_WORKFLOW_STATE;
  return state.byWorkspaceKey[savedWorkflowStoreKey(target)] ?? EMPTY_SAVED_WORKFLOW_STATE;
}
