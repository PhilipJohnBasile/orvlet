// What another app may see and start through "Use Orvlet from other apps"
// (specs/mcp-server-mode.md). Pure: projects come from the window's project tabs, tasks from the
// Agent Manager model, models from the provider settings view. A new task only ever runs in Ask
// before changes (optionally with plan mode on); never Edit automatically or Full access.
import {
  DEFAULT_MAIN_AGENT_PROFILE_ID,
  DOT_MAIN_AGENT_PROFILE_ID,
  ORCHESTRATOR_MAIN_AGENT_PROFILE_ID,
  PLANNER_MAIN_AGENT_PROFILE_ID,
} from "@orvlet/shared/agent-profiles";
import {
  mcpBridgeError,
  mcpBridgeParamsSchemas,
  mcpBridgeWindowTaskOpenParamsSchema,
  type McpBridgeError,
  type McpBridgeWindowRequest,
  MCP_BRIDGE_MAX_MODELS,
  MCP_BRIDGE_MAX_TASKS,
  MCP_BRIDGE_MAX_USAGE_MODELS,
  MCP_BRIDGE_MAX_USAGE_PROVIDERS,
  MCP_BRIDGE_MAX_WORKSPACES,
  type AppUsageSnapshot,
  type McpBridgeModel,
  type McpBridgeResult,
  type McpBridgeTask,
  type McpBridgeTaskMode,
  type McpBridgeWorkspace,
  ideContextPromptItems,
  type IdeContext,
  type ModelSelection,
} from "@orvlet/shared";
import type { ProviderRateLimitSnapshot } from "@orvlet/shared/provider-rate-limits";
import { outputValueExceedsCap } from "@orvlet/shared/run-output";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { buildPromptWithConversationSelections } from "@/lib/conversationSelectionReference.js";
import { isLocalNetworkProviderBaseUrl } from "@orvlet/provider";
import {
  formatAgentManagerToolName,
  type AgentManagerEntry,
  type AgentManagerGroup,
  type AgentManagerProjectInput,
} from "@/agent-manager/agentManagerModel.js";
import {
  getProviderFormLabel,
  type ProviderSettingsFormProvider,
} from "@/lib/providerSettingsFormTypes.js";

const TITLE_CHARS = 200;

function oneLine(value: string, max = TITLE_CHARS): string {
  const text = value.replace(/\s+/gu, " ").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** The workspace key: `workspaceIdentity?.trim() || workspacePath`. */
export function workspaceKeyOf(target: {
  workspacePath: string;
  workspaceIdentity?: string;
}): string {
  return target.workspaceIdentity?.trim() || target.workspacePath;
}

export function buildMcpBridgeWorkspaces(
  projects: readonly AgentManagerProjectInput[],
): McpBridgeWorkspace[] {
  const seen = new Set<string>();
  const workspaces: McpBridgeWorkspace[] = [];
  for (const project of projects) {
    const workspace = workspaceKeyOf(project);
    if (!workspace || seen.has(workspace)) continue;
    seen.add(workspace);
    workspaces.push({
      name:
        oneLine(project.hostLabel ? `${project.label} (${project.hostLabel})` : project.label) ||
        workspace,
      workspace,
      remote: Boolean(project.endpointKey),
      noProject: project.isNoProject,
    });
    if (workspaces.length >= MCP_BRIDGE_MAX_WORKSPACES) break;
  }
  return workspaces;
}

/**
 * The project a start request names, matched by workspace key only. A remote workspace is keyed by
 * its identity, so a bare path never matches it even when the paths are equal.
 */
export function findMcpBridgeProject(
  projects: readonly AgentManagerProjectInput[],
  workspace: string,
): AgentManagerProjectInput | undefined {
  return projects.find((project) => workspaceKeyOf(project) === workspace);
}

/**
 * The project IDE context belongs to (specs/ide-companion.md, "Matching the project"): a local
 * project whose key is exactly the folder path. A remote project never matches, even when its path
 * or key is equal.
 */
export function findIdeContextProject(
  projects: readonly AgentManagerProjectInput[],
  workspace: string,
): AgentManagerProjectInput | undefined {
  return projects.find((project) => !project.endpointKey && workspaceKeyOf(project) === workspace);
}

/** The text of a task or message from another app: the text, plus the IDE context it carries. */
export function mcpBridgeTextWithIdeContext(
  prompt: string,
  context: IdeContext | undefined,
): string {
  if (!context) return prompt;
  return buildPromptWithConversationSelections(prompt, ideContextPromptItems(context));
}

export function buildMcpBridgeTasks(
  groups: readonly AgentManagerGroup[],
  untitled: string,
  workspace?: string,
): McpBridgeTask[] {
  const tasks: McpBridgeTask[] = [];
  const seen = new Set<string>();
  for (const group of groups) {
    for (const entry of group.entries) {
      if (tasks.length >= MCP_BRIDGE_MAX_TASKS) return tasks;
      const key = workspaceKeyOf(entry);
      const scopedId = JSON.stringify([key, entry.taskId]);
      if (seen.has(scopedId)) continue;
      if (workspace !== undefined && key !== workspace) continue;
      seen.add(scopedId);
      const step = entry.currentTool
        ? formatAgentManagerToolName(entry.currentTool)
        : (entry.currentStep ?? entry.currentPhase);
      tasks.push({
        taskId: entry.taskId,
        ...(entry.createdAt !== undefined ? { createdAt: entry.createdAt } : {}),
        title: oneLine(entry.title || untitled),
        project: oneLine(group.label),
        workspace: key,
        remote: group.isRemote,
        status: entry.status,
        since: Math.max(0, Math.round(entry.since)),
        ...(entry.modelLabel ? { model: oneLine(entry.modelLabel) } : {}),
        ...(step ? { step: oneLine(step) } : {}),
        ...(entry.branch ? { branch: oneLine(entry.branch) } : {}),
      });
    }
  }
  return tasks;
}

/**
 * `tasks.search` (row 3176, specs/mcp-server-mode.md "Controlling a task from another app"):
 * the listed tasks whose title, project name or worktree branch contains the query,
 * case-insensitively. The window answers from what it already lists; Main merges and caps.
 */
export function searchMcpBridgeTasks(
  groups: readonly AgentManagerGroup[],
  untitled: string,
  input: { query: string; workspace?: string; limit?: number },
): McpBridgeTask[] {
  const needle = input.query.trim().toLocaleLowerCase();
  return buildMcpBridgeTasks(groups, untitled, input.workspace)
    .filter((task) =>
      [task.title, task.project, task.branch].some(
        (value) => value !== undefined && value.toLocaleLowerCase().includes(needle),
      ),
    )
    .slice(0, Math.min(input.limit ?? 50, MCP_BRIDGE_MAX_TASKS));
}

/** The window's answer to `tasks.list` and `tasks.search` (row 3176), validated like every request. */
export function answerMcpBridgeTaskRows(
  request: McpBridgeWindowRequest,
  groups: readonly AgentManagerGroup[],
  untitled: string,
): { ok: true; result: unknown } | { ok: false; error: McpBridgeError } {
  if (request.method === "tasks.list") {
    const params = mcpBridgeParamsSchemas["tasks.list"].safeParse(request.params);
    return params.success
      ? { ok: true, result: { tasks: buildMcpBridgeTasks(groups, untitled, params.data.workspace) } }
      : { ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") };
  }
  const params = mcpBridgeParamsSchemas["tasks.search"].safeParse(request.params);
  return params.success
    ? { ok: true, result: { tasks: searchMcpBridgeTasks(groups, untitled, params.data) } }
    : { ok: false, error: mcpBridgeError("invalid_params", "Invalid parameters.") };
}

/** Enabled providers' selectable models; no endpoint, header or credential leaves the window. */
export function buildMcpBridgeModels(
  providers: readonly ProviderSettingsFormProvider[],
): McpBridgeModel[] {
  const models: McpBridgeModel[] = [];
  for (const provider of providers) {
    if (!provider.enabled || !provider.executable) continue;
    const local = isLocalNetworkProviderBaseUrl(provider.config.api?.baseUrl);
    for (const model of provider.models) {
      if (!model.selectable || !model.executable) continue;
      models.push({
        provider: provider.providerId.slice(0, 256),
        providerName: getProviderFormLabel(provider).slice(0, 256),
        model: model.modelId.slice(0, 512),
        local,
      });
      if (models.length >= MCP_BRIDGE_MAX_MODELS) return models;
    }
  }
  return models;
}

/**
 * The `usage.read` answer (specs/mcp-server-mode.md, "Usage"): a bounded projection of the local
 * usage snapshot — summary and per-model counts only, never task titles, projects or message text —
 * plus the provider-reported rate limits the task's agent last saw, without credential references.
 * Models keep the snapshot's order (most used first) up to the bridge bound.
 */
export function buildMcpBridgeUsage(
  snapshot: AppUsageSnapshot,
  rateLimits: readonly ProviderRateLimitSnapshot[] | undefined,
  rateLimitsNote?: string,
): McpBridgeResult<"usage.read"> {
  const { summary } = snapshot;
  return {
    range: snapshot.range,
    generatedAt: Math.max(0, Math.round(snapshot.generatedAt)),
    summary: {
      totalTokens: summary.totalTokens,
      inputTokens: summary.inputTokens,
      outputTokens: summary.outputTokens,
      reasoningTokens: summary.reasoningTokens,
      cacheCreationTokens: summary.cacheCreationTokens,
      cacheReadTokens: summary.cacheReadTokens,
      totalSessions: summary.totalSessions,
      totalTurns: summary.totalTurns,
      toolCallCount: summary.toolCallCount,
      ...(summary.costUsd !== undefined ? { costUsd: summary.costUsd } : {}),
      ...(summary.unpricedTokens !== undefined ? { unpricedTokens: summary.unpricedTokens } : {}),
    },
    models: snapshot.models.slice(0, MCP_BRIDGE_MAX_USAGE_MODELS).map((model) => ({
      model: (model.modelId ?? "unknown").slice(0, 512),
      totalTokens: model.totalTokens,
      inputTokens: model.inputTokens,
      outputTokens: model.outputTokens,
      requestCount: model.requestCount,
      ...(model.costUsd !== undefined ? { costUsd: model.costUsd } : {}),
    })),
    ...(rateLimits
      ? {
          rateLimits: {
            providers: rateLimits.slice(0, MCP_BRIDGE_MAX_USAGE_PROVIDERS).map((provider) => ({
              provider: provider.providerId.slice(0, 256),
              observedAt: provider.observedAt.slice(0, 64),
              httpStatus: provider.httpStatus,
              windows: provider.windows,
              ...(provider.retryAfterAt ? { retryAfterAt: provider.retryAfterAt.slice(0, 64) } : {}),
            })),
          },
        }
      : {}),
    ...(rateLimitsNote ? { rateLimitsNote: rateLimitsNote.slice(0, 300) } : {}),
  };
}

/**
 * The first input of a task started from another app: Ask before changes, with plan mode on for
 * `plan` (how the composer submits Plan). No other mode can be produced.
 */
export function mcpBridgeFirstInput(
  prompt: string,
  mode: McpBridgeTaskMode,
  modelSelection?: ModelSelection,
  outputSchema?: Record<string, unknown>,
): {
  text: string;
  mode: "build";
  planEnabled: boolean;
  modelSelection?: ModelSelection;
  outputSchema?: Record<string, unknown>;
} {
  return {
    text: prompt,
    mode: "build",
    planEnabled: mode === "plan",
    ...(modelSelection ? { modelSelection: structuredClone(modelSelection) } : {}),
    ...(outputSchema ? { outputSchema: structuredClone(outputSchema) } : {}),
  };
}

type EnvironmentCallerMode = NonNullable<McpBridgeResult<"tasks.read">["task"]["environmentCallerMode"]>;

export function isDelegatedSubagentTask(taskId: string | undefined, groups: readonly AgentManagerGroup[]): boolean {
  if (!taskId) return false;
  for (const group of groups) {
    for (const entry of group.entries) {
      if (entry.subagents.some((sub) => sub.childSessionId === taskId)) return true;
    }
  }
  return false;
}

export function projectLiveEnvironmentCallerMode(
  { control, config }: Pick<ConversationSnapshot, "control" | "config">,
  delegated: boolean,
): EnvironmentCallerMode {
  if (delegated || control.phase !== "running" || !control.activeWorks.some(
    (work) => work.kind === "primaryTurn" || work.kind === "goalContinuation",
  )) return "read-only";
  return projectEnvironmentCallerMode(config);
}

function environmentMode(mode: string): EnvironmentCallerMode {
  switch (mode) {
    case "plan": return "plan";
    case "default":
    case "build":
    case "edit":
    case "autoEdit":
    case "ask":
      return "default";
    case "full-access":
    case "yolo":
    case "turbo":
      return "full-access";
    default:
      return "read-only";
  }
}

/** Project the authorization decision from the same live snapshot as task status. */
export function projectEnvironmentCallerMode(
  config: Pick<ConversationSnapshot["config"], "mode" | "planEnabled" | "permissionProfile" | "agentProfile" | "externalAgent">,
): EnvironmentCallerMode {
  if (config.planEnabled || config.mode === "plan") return "plan";
  if (config.permissionProfile && config.permissionProfile.id !== "full-access") return "read-only";
  if (config.agentProfile) {
    const { id } = config.agentProfile;
    if (id === PLANNER_MAIN_AGENT_PROFILE_ID) {
      if (config.planEnabled !== false) return "plan";
    } else if (id !== DEFAULT_MAIN_AGENT_PROFILE_ID && id !== ORCHESTRATOR_MAIN_AGENT_PROFILE_ID && id !== DOT_MAIN_AGENT_PROFILE_ID) {
      return "read-only";
    }
  }
  const local = environmentMode(config.mode);
  const external = config.externalAgent;
  if (!external || local === "read-only") return local;
  const modes = external.options?.filter((option) => option.category === "mode");
  const mode = modes?.length === 1 ? modes[0] : undefined;
  if (!mode || external.executionRole) return "read-only";
  const saved = external.selectedOptions?.[mode.id];
  if (saved !== undefined && saved !== mode.currentValue) return "read-only";
  if (mode.currentValue === "ask" || !mode.values.some((item) => item.id === mode.currentValue)) return "read-only";
  const reported = environmentMode(mode.currentValue);
  return reported === "full-access" ? local : reported;
}

/**
 * Extracts the latest turn's validated structured output and latest run failure diagnostic from a
 * live conversation snapshot for `tasks.read` (specs/typed-turn-outputs.md).
 */
export function projectMcpBridgeTaskOutputAndFailure(
  snapshot: ConversationSnapshot,
): { output?: unknown; latestRunFailureReason?: string } {
  let output: unknown;
  let hasOutput = false;
  for (let index = snapshot.rows.window.length - 1; index >= 0; index -= 1) {
    const row = snapshot.rows.window[index];
    if (row?.kind !== "turnHeader" || row.executionKind === "controlOnly") continue;
    if (row.structuredOutput !== undefined && !outputValueExceedsCap(row.structuredOutput)) {
      output = row.structuredOutput;
      hasOutput = true;
    }
    break;
  }
  const error = snapshot.control.lastError;
  const errorMessage = error?.message?.trim() ?? "";
  const rawFailure =
    (errorMessage && errorMessage !== "Turn execution failed" ? errorMessage : "") ||
    error?.underlyingErrorMessage?.trim() ||
    error?.detail?.trim() ||
    errorMessage ||
    (snapshot.control.phase === "error" || snapshot.control.phase === "completedInterrupted"
      ? snapshot.interruption?.failureDetail?.trim()
      : undefined);
  const latestRunFailureReason = rawFailure ? rawFailure.slice(0, 1_000) : undefined;
  return {
    ...(hasOutput ? { output } : {}),
    ...(latestRunFailureReason ? { latestRunFailureReason } : {}),
  };
}

export function mcpBridgeEntryScope(entry: AgentManagerEntry) {
  return {
    workspacePath: entry.workspacePath,
    ...(entry.workspaceIdentity ? { workspaceIdentity: entry.workspaceIdentity } : {}),
    ...(entry.remoteSessionId ? { remoteSessionId: entry.remoteSessionId } : {}),
  };
}

export function mcpBridgeProjectScope(project: AgentManagerProjectInput) {
  return {
    workspacePath: project.workspacePath,
    ...(project.workspaceIdentity?.trim() ? { workspaceIdentity: project.workspaceIdentity } : {}),
    ...(project.endpointKey ? { remoteSessionId: project.endpointKey } : {}),
  };
}

/**
 * Requests an `orvlet://shortcuts/...` action may make of a window even while "Use Orvlet from
 * other apps" is off (specs/shortcuts-and-spotlight.md): list the open projects, and start a task
 * after the user confirmed it in Main's sheet.
 */
export function isShortcutWindowRequest(request: McpBridgeWindowRequest): boolean {
  return (
    request.origin === "shortcut" &&
    (request.method === "workspaces.list" ||
      request.method === "shortcuts.matchOrigin" ||
      request.method === "shortcuts.newTask" ||
      request.method === "tasks.list" ||
      request.method === "tasks.start" ||
      (request.method === "tasks.open" &&
        mcpBridgeWindowTaskOpenParamsSchema.safeParse(request.params).data?.workspace !==
          undefined))
  );
}
