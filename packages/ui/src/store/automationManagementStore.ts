/* eslint-disable max-lines -- Scheduled task management store consolidates list/run history/CRUD and immediate operations; to be broken down once stabilized. */
import { create } from "zustand";
import {
  AUTOMATION_CREATE_LIMIT,
  AUTOMATION_CREATE_LIMIT_ERROR_CODE,
  isAutomationCreateLimitError,
  type OrvletAutomation,
  type OrvletAutomationProjectTarget,
  type OrvletAutomationRun,
  type OrvletAutomationScheduleRule,
  type OrvletAutomationRunBudget,
  type OrvletAutomationEventTrigger,
  type OrvletAutomationCatchUpPolicy,
  type ModelSelection,
  type AutomationExecutionTarget,
} from "@orvlet/shared";
import type { IOrvletAgentService } from "@orvlet/services";
import { logger } from "@/logger.js";

// scheduled task (automation) management store: talks to orvlet-agent RPC (list / create / edit / enable / run / delete + run history).
// Same paradigm as pluginManagementStore: cache by workspace; on switch, backfill the cache to avoid flashing.

/** Per-automation run history cache (keyed by automationId, with loading/data/error). */
export interface AutomationRunsEntry {
  status: "loading" | "loaded" | "error";
  runs?: OrvletAutomationRun[];
  error?: string;
}

export type AutomationRunNowResult = "queued" | "duplicate" | "failed";

export interface CreateAutomationInput {
  contextMode?: import("@orvlet/shared").AutomationContextMode;
  title: string;
  cronExpr: string;
  prompt: string;
  outputSchema?: Record<string, unknown>;
  modelSelection?: ModelSelection;
  mode?: string;
  recurring?: boolean;
  maxRuns?: number;
  endAt?: number;
  scheduleRule?: OrvletAutomationScheduleRule;
  budget?: OrvletAutomationRunBudget;
  /** Event trigger instead of a schedule (specs/automation-triggers.md). */
  eventTrigger?: OrvletAutomationEventTrigger;
  /** Missed-run behaviour (specs/scheduled-tasks.md). */
  catchUpPolicy?: OrvletAutomationCatchUpPolicy;
  /** Runs on a user-owned runner (specs/runner-scheduled-automations-row1361.md); creation only. */
  executionTarget?: AutomationExecutionTarget;
  /** An idle-time task (specs/idle-time-tasks.md); creation only. */
  idleConditions?: import("@orvlet/shared").IdleTaskConditions;
  /** RFC 5545 recurrence rule instead of cron (specs/scheduled-tasks.md, "Recurrence rules"). */
  rrule?: string;
  /** More projects the task runs in (specs/scheduled-tasks.md, "Several projects"). */
  extraProjects?: OrvletAutomationProjectTarget[];
  /** No schedule: the task runs only from Run now. */
  manualOnly?: boolean;
  // Target project; when absent, use the project of the current list in the store. The full-page create can change the project.
  workspacePath?: string;
  workspaceIdentity?: string;
}

export interface UpdateAutomationInput {
  contextMode?: import("@orvlet/shared").AutomationContextMode;
  title?: string;
  cronExpr?: string;
  prompt?: string;
  outputSchema?: Record<string, unknown> | null;
  modelSelection?: ModelSelection | null;
  mode?: string | null;
  recurring?: boolean;
  maxRuns?: number | null;
  endAt?: number | null;
  scheduleRule?: OrvletAutomationScheduleRule | null;
  scheduleEditedByUser?: boolean;
  budget?: OrvletAutomationRunBudget | null;
  /** null switches back to a schedule. */
  eventTrigger?: OrvletAutomationEventTrigger | null;
  catchUpPolicy?: OrvletAutomationCatchUpPolicy;
  /** null dismisses the "missed" notice (specs/scheduled-tasks.md). */
  missedRunAt?: null;
  /** Text: use this RFC 5545 rule; null: back to cron. */
  rrule?: string | null;
  /** null or []: only the task's own workspace. */
  extraProjects?: OrvletAutomationProjectTarget[] | null;
  /** true: Run now only; false: scheduled again (send the schedule too). */
  manualOnly?: boolean;
  /** Move this scheduled task onto another thread in the same workspace, or null to detach. */
  targetTaskId?: string | null;
}

interface AutomationManagementState {
  workspacePath: string | null;
  workspaceIdentity: string | null;
  automations: OrvletAutomation[];
  loading: boolean;
  error: string | null;
  // Ongoing operation tags are used to disable the matching button (e.g. `automation:delete:<id>`).
  operationId: string | null;
  runsCache: Record<string, AutomationRunsEntry>;
  initialize: (params: {
    workspacePath: string;
    workspaceIdentity?: string;
    agentService: IOrvletAgentService;
  }) => Promise<void>;
  refresh: (agentService: IOrvletAgentService) => Promise<void>;
  createAutomation: (
    input: CreateAutomationInput,
    agentService: IOrvletAgentService,
  ) => Promise<OrvletAutomation | null>;
  updateAutomation: (
    automationId: string,
    input: UpdateAutomationInput,
    agentService: IOrvletAgentService,
  ) => Promise<boolean>;
  deleteAutomation: (automationId: string, agentService: IOrvletAgentService) => Promise<void>;
  setEnabled: (
    automationId: string,
    enabled: boolean,
    agentService: IOrvletAgentService,
  ) => Promise<void>;
  restartAutomation: (automationId: string, agentService: IOrvletAgentService) => Promise<void>;
  /** Run immediately once; queued / duplicate / failed are all toasted by the caller. */
  runAutomationNow: (
    automationId: string,
    agentService: IOrvletAgentService,
  ) => Promise<AutomationRunNowResult>;
  loadRuns: (
    automationId: string,
    agentService: IOrvletAgentService,
    force?: boolean,
  ) => Promise<void>;
  deleteRun: (
    automationId: string,
    runId: string,
    agentService: IOrvletAgentService,
  ) => Promise<void>;
  /** Cancels a running runner run (specs/runner-scheduled-automations-row1361.md). */
  cancelRun: (automationId: string, runId: string, agentService: IOrvletAgentService) => Promise<void>;
  /** Mark all as read: every finished run of the task's history; resolves to how many changed (row 1911). */
  markRunsRead: (automationId: string, agentService: IOrvletAgentService) => Promise<number>;
  /** Archives every finished run in one action; resolves to how many were archived (row 1911). */
  archiveRuns: (automationId: string, agentService: IOrvletAgentService) => Promise<number>;
  /** Brings archived runs back into the history. */
  unarchiveRuns: (automationId: string, agentService: IOrvletAgentService) => Promise<number>;
}

function toMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

let automationLoadSeq = 0;
const inFlightRunNowAutomationIds = new Set<string>();

function sameWorkspace(
  current: Pick<AutomationManagementState, "workspacePath" | "workspaceIdentity">,
  workspacePath: string,
  workspaceIdentity: string | null,
): boolean {
  return current.workspacePath === workspacePath && current.workspaceIdentity === workspaceIdentity;
}

function resolveAutomationActionScope(
  state: Pick<AutomationManagementState, "automations" | "workspacePath" | "workspaceIdentity">,
  automationId: string,
): { workspacePath: string; workspaceIdentity: string | null } | null {
  const automation = state.automations.find((candidate) => candidate.automationId === automationId);
  const workspacePath = automation?.workspacePath ?? state.workspacePath;
  if (!workspacePath) return null;
  return {
    workspacePath,
    workspaceIdentity: automation?.workspaceIdentity ?? state.workspaceIdentity,
  };
}

async function loadInto(
  set: (partial: Partial<AutomationManagementState>) => void,
  get: () => AutomationManagementState,
  params: {
    workspacePath: string;
    workspaceIdentity: string | null;
    agentService: IOrvletAgentService;
    requestId: number;
  },
): Promise<void> {
  const { workspacePath, workspaceIdentity, agentService, requestId } = params;
  try {
    // Scheduled task management view shows all the tasks of the project, not filtered by the current workspace (create/edit still carries the project).
    const automations = await agentService.listAllAutomations();
    if (
      requestId !== automationLoadSeq ||
      !sameWorkspace(get(), workspacePath, workspaceIdentity)
    ) {
      return;
    }
    set({ automations, loading: false });
  } catch (error) {
    if (
      requestId !== automationLoadSeq ||
      !sameWorkspace(get(), workspacePath, workspaceIdentity)
    ) {
      return;
    }
    logger.error("[automations] load failed", {
      workspacePath,
      error: toMessage(error),
    });
    set({ error: toMessage(error), loading: false });
  }
}

/** One bulk action on a task's run history, then a reload of that history (ledger row 1911). */
async function runBulkRunAction(
  set: (partial: Partial<AutomationManagementState>) => void,
  get: () => AutomationManagementState,
  automationId: string,
  agentService: IOrvletAgentService,
  name: string,
  call: (
    service: IOrvletAgentService,
    scope: { automationId: string; workspacePath: string; workspaceIdentity?: string },
  ) => Promise<number>,
): Promise<number> {
  const actionScope = resolveAutomationActionScope(get(), automationId);
  if (!actionScope) return 0;
  set({ operationId: `automation:${name}Runs:${automationId}`, error: null });
  try {
    const changed = await call(agentService, {
      automationId,
      workspacePath: actionScope.workspacePath,
      ...(actionScope.workspaceIdentity ? { workspaceIdentity: actionScope.workspaceIdentity } : {}),
    });
    await get().loadRuns(automationId, agentService, true);
    return changed;
  } catch (error) {
    logger.error("[automations] bulk run action failed", { automationId, action: name, error: toMessage(error) });
    set({ error: toMessage(error) });
    return 0;
  } finally {
    set({ operationId: null });
  }
}

export const useAutomationManagementStore = create<AutomationManagementState>((set, get) => ({
  workspacePath: null,
  workspaceIdentity: null,
  automations: [],
  loading: false,
  error: null,
  operationId: null,
  runsCache: {},

  async initialize({ workspacePath, workspaceIdentity, agentService }) {
    const normalizedIdentity = workspaceIdentity?.trim() || null;
    const requestId = ++automationLoadSeq;
    const current = get();
    const hasCache =
      current.automations.length > 0 &&
      current.workspacePath === workspacePath &&
      current.workspaceIdentity === normalizedIdentity;
    set({
      workspacePath,
      workspaceIdentity: normalizedIdentity,
      // When cache is available, refresh and save lists to avoid flashing when switching workspace; if no cache, show blocking loading.
      loading: !hasCache,
      error: null,
      operationId: null,
      automations: hasCache ? current.automations : [],
      // When switching workspace, reset run history (remembered by automationId; it is meaningless across workspaces).
      ...(hasCache ? {} : { runsCache: {} }),
    });
    await loadInto(set, get, {
      workspacePath,
      workspaceIdentity: normalizedIdentity,
      agentService,
      requestId,
    });
  },

  async refresh(agentService) {
    const { workspacePath, workspaceIdentity } = get();
    if (!workspacePath) return;
    const requestId = ++automationLoadSeq;
    set({ error: null });
    await loadInto(set, get, {
      workspacePath,
      workspaceIdentity,
      agentService,
      requestId,
    });
  },

  async createAutomation(input, agentService) {
    const { automations, workspacePath, workspaceIdentity } = get();
    if (!workspacePath) return null;
    if (automations.length >= AUTOMATION_CREATE_LIMIT) {
      // Create entries are scattered across forms, templates and sessions; a single unlock button can still be overlooked.
      // Store works with the management page's full-list quick rejection; service-level transactions continue to take over the final consistency tests.
      set({
        error: `[${AUTOMATION_CREATE_LIMIT_ERROR_CODE}] automation limit reached`,
      });
      return null;
    }
    set({ operationId: `automation:create:${input.title}`, error: null });
    try {
      const created = await agentService.createAutomation({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        ...input,
      });
      const requestId = ++automationLoadSeq;
      await loadInto(set, get, {
        workspacePath,
        workspaceIdentity,
        agentService,
        requestId,
      });
      return created;
    } catch (error) {
      const message = toMessage(error);
      if (isAutomationCreateLimitError(error)) {
        logger.warn("[automations] create blocked by limit", {
          limit: AUTOMATION_CREATE_LIMIT,
        });
      } else {
        logger.error("[automations] create failed", { error: message });
      }
      set({ error: message });
      return null;
    } finally {
      set({ operationId: null });
    }
  },

  async updateAutomation(automationId, input, agentService) {
    const state = get();
    const viewWorkspacePath = state.workspacePath;
    if (!viewWorkspacePath) return false;
    const actionScope = resolveAutomationActionScope(state, automationId);
    if (!actionScope) return false;
    set({ operationId: `automation:update:${automationId}`, error: null });
    try {
      await agentService.updateAutomation({
        workspacePath: actionScope.workspacePath,
        ...(actionScope.workspaceIdentity
          ? { workspaceIdentity: actionScope.workspaceIdentity }
          : {}),
        automationId,
        ...input,
      });
      const requestId = ++automationLoadSeq;
      await loadInto(set, get, {
        workspacePath: viewWorkspacePath,
        workspaceIdentity: state.workspaceIdentity,
        agentService,
        requestId,
      });
      return true;
    } catch (error) {
      logger.error("[automations] update failed", {
        automationId,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
      return false;
    } finally {
      set({ operationId: null });
    }
  },

  async deleteAutomation(automationId, agentService) {
    const state = get();
    const viewWorkspacePath = state.workspacePath;
    if (!viewWorkspacePath) return;
    const actionScope = resolveAutomationActionScope(state, automationId);
    if (!actionScope) return;
    set({ operationId: `automation:delete:${automationId}`, error: null });
    try {
      await agentService.deleteAutomation({
        workspacePath: actionScope.workspacePath,
        ...(actionScope.workspaceIdentity
          ? { workspaceIdentity: actionScope.workspaceIdentity }
          : {}),
        automationId,
      });
      const requestId = ++automationLoadSeq;
      await loadInto(set, get, {
        workspacePath: viewWorkspacePath,
        workspaceIdentity: state.workspaceIdentity,
        agentService,
        requestId,
      });
    } catch (error) {
      logger.error("[automations] delete failed", {
        automationId,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
    } finally {
      set({ operationId: null });
    }
  },

  async setEnabled(automationId, enabled, agentService) {
    const state = get();
    const viewWorkspacePath = state.workspacePath;
    if (!viewWorkspacePath) return;
    const actionScope = resolveAutomationActionScope(state, automationId);
    if (!actionScope) return;
    set({
      operationId: `automation:setEnabled:${automationId}`,
      error: null,
    });
    try {
      await agentService.setAutomationEnabled({
        workspacePath: actionScope.workspacePath,
        ...(actionScope.workspaceIdentity
          ? { workspaceIdentity: actionScope.workspaceIdentity }
          : {}),
        automationId,
        enabled,
      });
      // The editing page holds when opened automation Objects: If only wait listAllAutomations
      // Back source, the menu document will be clicked to suspend/The restore continues to show the old state.
      set({
        automations: get().automations.map((automation) =>
          automation.automationId === automationId
            ? {
                ...automation,
                enabled,
                lifecycleStatus: enabled ? "active" : "paused",
              }
            : automation,
        ),
      });
      const requestId = ++automationLoadSeq;
      await loadInto(set, get, {
        workspacePath: viewWorkspacePath,
        workspaceIdentity: state.workspaceIdentity,
        agentService,
        requestId,
      });
    } catch (error) {
      logger.error("[automations] setEnabled failed", {
        automationId,
        enabled,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
    } finally {
      set({ operationId: null });
    }
  },

  async restartAutomation(automationId, agentService) {
    const state = get();
    const viewWorkspacePath = state.workspacePath;
    if (!viewWorkspacePath) return;
    const actionScope = resolveAutomationActionScope(state, automationId);
    if (!actionScope) return;
    set({ operationId: `automation:restart:${automationId}`, error: null });
    try {
      await agentService.restartAutomation({
        workspacePath: actionScope.workspacePath,
        ...(actionScope.workspaceIdentity
          ? { workspaceIdentity: actionScope.workspaceIdentity }
          : {}),
        automationId,
      });
      const requestId = ++automationLoadSeq;
      await loadInto(set, get, {
        workspacePath: viewWorkspacePath,
        workspaceIdentity: state.workspaceIdentity,
        agentService,
        requestId,
      });
    } catch (error) {
      logger.error("[automations] restart failed", {
        automationId,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
    } finally {
      set({ operationId: null });
    }
  },

  async runAutomationNow(automationId, agentService) {
    const state = get();
    const viewWorkspacePath = state.workspacePath;
    if (!viewWorkspacePath) return "failed";
    const actionScope = resolveAutomationActionScope(state, automationId);
    if (!actionScope) return "failed";
    if (inFlightRunNowAutomationIds.has(automationId)) {
      return "duplicate";
    }
    // React The disable button is one rendering delay, and the continuous click will be on UI Updated before reintroduction.
    // Only in the present RPC Use synchronized memory locks during the request; recovering the entrance after the request returns;
    // Activity run Repeat continues to give up host single-flight return duplicate.
    inFlightRunNowAutomationIds.add(automationId);
    set({ operationId: `automation:runNow:${automationId}`, error: null });
    try {
      const result = await agentService.runAutomationNow({
        workspacePath: actionScope.workspacePath,
        ...(actionScope.workspaceIdentity
          ? { workspaceIdentity: actionScope.workspaceIdentity }
          : {}),
        automationId,
      });
      if (result.status === "duplicate") {
        return "duplicate";
      }
      const requestId = ++automationLoadSeq;
      await loadInto(set, get, {
        workspacePath: viewWorkspacePath,
        workspaceIdentity: state.workspaceIdentity,
        agentService,
        requestId,
      });
      return "queued";
    } catch (error) {
      logger.error("[automations] runNow failed", {
        automationId,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
      return "failed";
    } finally {
      inFlightRunNowAutomationIds.delete(automationId);
      set({ operationId: null });
    }
  },

  async loadRuns(automationId, agentService, force = false) {
    const state = get();
    const viewWorkspacePath = state.workspacePath;
    if (!viewWorkspacePath) return;
    const actionScope = resolveAutomationActionScope(state, automationId);
    if (!actionScope) return;
    const { runsCache } = state;
    const cached = runsCache[automationId];
    if (!force && cached && cached.status !== "error") return;
    set({
      runsCache: {
        ...get().runsCache,
        [automationId]: { status: "loading" },
      },
    });
    try {
      const runs = await agentService.listAutomationRuns({
        workspacePath: actionScope.workspacePath,
        ...(actionScope.workspaceIdentity
          ? { workspaceIdentity: actionScope.workspaceIdentity }
          : {}),
        automationId,
      });
      if (!sameWorkspace(get(), viewWorkspacePath, state.workspaceIdentity)) {
        return;
      }
      set({
        runsCache: {
          ...get().runsCache,
          [automationId]: { status: "loaded", runs },
        },
      });
    } catch (error) {
      if (!sameWorkspace(get(), viewWorkspacePath, state.workspaceIdentity)) {
        return;
      }
      logger.error("[automations] load runs failed", {
        automationId,
        error: toMessage(error),
      });
      set({
        runsCache: {
          ...get().runsCache,
          [automationId]: { status: "error", error: toMessage(error) },
        },
      });
    }
  },

  async cancelRun(automationId, runId, agentService) {
    const actionScope = resolveAutomationActionScope(get(), automationId);
    if (!actionScope || !agentService.cancelAutomationRun) return;
    set({ operationId: `automation:cancelRun:${runId}`, error: null });
    try {
      await agentService.cancelAutomationRun({
        workspacePath: actionScope.workspacePath,
        ...(actionScope.workspaceIdentity ? { workspaceIdentity: actionScope.workspaceIdentity } : {}),
        runId,
      });
      await get().loadRuns(automationId, agentService, true);
    } catch (error) {
      logger.error("[automations] cancel run failed", { runId, error: toMessage(error) });
      set({ error: toMessage(error) });
    } finally {
      set({ operationId: null });
    }
  },

  async markRunsRead(automationId, agentService) {
    return runBulkRunAction(set, get, automationId, agentService, "markRead", (service, scope) => service.markAutomationRunsRead(scope));
  },

  async archiveRuns(automationId, agentService) {
    return runBulkRunAction(set, get, automationId, agentService, "archive", (service, scope) => service.archiveAutomationRuns(scope));
  },

  async unarchiveRuns(automationId, agentService) {
    return runBulkRunAction(set, get, automationId, agentService, "unarchive", (service, scope) => service.unarchiveAutomationRuns(scope));
  },

  async deleteRun(automationId, runId, agentService) {
    const state = get();
    const actionScope = resolveAutomationActionScope(state, automationId);
    if (!actionScope) return;
    set({ operationId: `automation:deleteRun:${runId}`, error: null });
    try {
      await agentService.deleteAutomationRun({
        workspacePath: actionScope.workspacePath,
        ...(actionScope.workspaceIdentity
          ? { workspaceIdentity: actionScope.workspaceIdentity }
          : {}),
        runId,
      });
      await get().loadRuns(automationId, agentService, true);
    } catch (error) {
      logger.error("[automations] delete run failed", {
        runId,
        error: toMessage(error),
      });
      set({ error: toMessage(error) });
    } finally {
      set({ operationId: null });
    }
  },
}));
