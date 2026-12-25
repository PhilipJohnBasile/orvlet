import { createProtocolOpenCodeTaskTransport } from "./opencode-task-transport.js";
import { createInMemorySessionEventStore } from "@orvlet/adapters/storage";
import type { ModelSelection } from "@orvlet/contracts";
import {
  orvletProviderTestModelConnectivityParamsSchema,
  orvletWorkspaceReadPresentationParamsSchema,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import type { OrvletApp, OrvletAppOptions } from "../app/types.js";
import { listProtocolSlashCommands } from "./slash-commands.js";
import {
  parseParams,
  type OrvletProtocolAgentServerContext,
  type OrvletProtocolSessionRecord,
} from "./server-types.js";
import { runSessionModelConfigMutation } from "../orvlet-protocol-v4/model-config-mutation.js";
import { createProviderRuntimeHeadersPort } from "./provider-runtime-headers.js";
import { createWorkflowWorktreePort } from "./workflow-worktree.js";
import { createProtocolReviewCommentResolvePort } from "./review-comment-resolve-port.js";
import { createProtocolSessionSearchPort } from "./session-search-port.js";
import { createProtocolUserTerminalPort } from "./user-terminal-port.js";
import { createProtocolLearnedShortcutPort } from "./learned-shortcut-port.js";
import { createProtocolKnowledgeSearchPort } from "./knowledge-search-port.js";
import { createProtocolGitHubReferencePort } from "./github-reference-port.js";
import { createProtocolGoogleWorkspacePort } from "./google-workspace-port.js";
import { createProtocolAccountConnectorPort } from "./account-connector-port.js";
import { createProtocolCodeMapPort } from "./code-map-port.js";
import { createProtocolEngineBuildPort } from "./engine-build-port.js";
import { createProtocolMotionPort } from "./motion-port.js";
import { createProtocolImageGenerationPort } from "./image-generation-port.js";
import { createProtocolMediaGenerationPort } from "./media-generation-port.js";
import { createProtocolWebSearchBackendPort } from "./web-search-backend-port.js";
import { createProtocolSuggestedTaskPort } from "./suggested-task-port.js";
import { createAlwaysInstructionsPort } from "../app/always-instructions-port.js";
import { createProtocolModelCouncilPort } from "./model-council-port.js";
import { createProtocolAppControlPort } from "./app-control-port.js";
import { createProtocolHtmlPreviewPort } from "./html-preview-port.js";

export async function readWorkspacePresentation(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
) {
  const params = parseParams(orvletWorkspaceReadPresentationParamsSchema, rawParams);
  return {
    workspace: params.workspace,
    mode: "build" as const,
    slashCommands: await listProtocolSlashCommands({
      // The gray gate is a host-judged workspace-level fact; the directory is equipped with a read process cache.
      dynamicWorkflowEnabled: context.appRuntimePreferences.dynamicWorkflowEnabled,
      env: context.deps.env,
      logger: context.logger,
      workingDirectory: params.workspace.workspacePath,
    }),
  };
}

export async function testProviderModelConnectivity(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
  abortSignal?: AbortSignal,
) {
  const params = parseParams(orvletProviderTestModelConnectivityParamsSchema, rawParams);
  // The previous Personal Config is written via the process watcher as a write event for permanently missing atoms; connect tests if this is not the first.
  // Updated and repeatedly reviewed Registry. Reapplied on official Registry refresh; configuration facts cannot be created.
  await context.deps.refreshProviderRegistry?.("provider-connectivity");
  const active = Array.from(context.sessions.values()).find(
    (record) => record.workspace.workspaceKey === params.workspace.workspaceKey,
  );
  const app =
    active?.app ??
    (await createWorkspaceOrvletApp(context, params.workspace, {
      env: context.deps.env,
      eventStore: createInMemorySessionEventStore(),
      runtimeConfig: { workingDirectory: params.workspace.workspacePath },
      sessionStore: context.deps.sessionStore,
      version: context.deps.version,
    }));
  try {
    await app.testModelConnectivity(
      { selection: params.selection as ModelSelection },
      { abortSignal },
    );
    return { success: true as const };
  } finally {
    if (!active) await app.close?.();
  }
}

export async function createWorkspaceOrvletApp(
  context: OrvletProtocolAgentServerContext,
  workspace: OrvletWorkspaceRef,
  options: Omit<OrvletAppOptions, "providerRegistry">,
): Promise<OrvletApp> {
  return context.deps.createOrvletApp({
    ...options,
    ...(options.sessionId && !options.openCodeTaskTransport ? { openCodeTaskTransport: createProtocolOpenCodeTaskTransport(context, workspace, String(options.sessionId)) } : {}),
    ...(options.providerRuntimeHeadersPort || !context.deps.requiresProviderRequestAuth
      ? {}
      : { providerRuntimeHeadersPort: createProviderRuntimeHeadersPort(context, workspace) }),
    workflowWorktreePort: options.workflowWorktreePort ?? createWorkflowWorktreePort(context, workspace),
    sessionSearchPort: options.sessionSearchPort ?? createProtocolSessionSearchPort(context, workspace),
    reviewCommentResolvePort: options.reviewCommentResolvePort ?? createProtocolReviewCommentResolvePort(context, workspace),
    userTerminalPort: options.userTerminalPort ?? createProtocolUserTerminalPort(context, workspace),
    learnedShortcutPort: options.learnedShortcutPort ?? createProtocolLearnedShortcutPort(context),
    knowledgeSearchPort:
      options.knowledgeSearchPort ?? createProtocolKnowledgeSearchPort(context, workspace),
    githubReferencePort:
      options.githubReferencePort ?? createProtocolGitHubReferencePort(context, workspace),
    googleWorkspacePort:
      options.googleWorkspacePort ?? createProtocolGoogleWorkspacePort(context, workspace),
    // AccountRead / AccountWrite through the owning Local Host (specs/account-connectors.md).
    accountConnectorPort: options.accountConnectorPort ?? createProtocolAccountConnectorPort(context, workspace),
    codeMapPort: options.codeMapPort ?? createProtocolCodeMapPort(context, workspace),
    engineBuildPort: options.engineBuildPort ?? createProtocolEngineBuildPort(context, workspace),
    motionPort: options.motionPort ?? createProtocolMotionPort(context, workspace),
    imageGenerationPort:
      options.imageGenerationPort ?? createProtocolImageGenerationPort(context, workspace),
    mediaGenerationPort:
      options.mediaGenerationPort ?? createProtocolMediaGenerationPort(context, workspace),
    // Instructions applied every turn, read on this host (specs/personalization.md).
    alwaysInstructionsPort:
      options.alwaysInstructionsPort ?? createAlwaysInstructionsPort({ env: context.deps.env }),
    webSearchBackendPort:
      options.webSearchBackendPort ?? createProtocolWebSearchBackendPort(context, workspace),
    suggestedTaskPort:
      options.suggestedTaskPort ?? createProtocolSuggestedTaskPort(context, workspace),
    appControlPort: options.appControlPort ?? createProtocolAppControlPort(context, workspace),
    modelCouncilPort: options.modelCouncilPort ?? createProtocolModelCouncilPort(context, workspace),
    htmlPreviewPort: options.htmlPreviewPort ?? createProtocolHtmlPreviewPort(context, workspace),
    platform: context.deps.platform,
    runtimeConfig: {
      ...options.runtimeConfig,
      // createOrvletApp sets a normalized workingDirectory to implement cwd. See the agreement.
      // workspacePath is injected separately per runtime; session persistence keeps the path indicated by the local workspaceKey.
      workspacePath: workspace.workspacePath,
      // Remote session identity is a separate isolation boundary: workspacePath/identity alone must not
      // merge attachments of the same remote workspace. Both session creation paths use this helper,
      // so they get the same isolation key.
      ...(workspace.remoteSessionId ? { remoteSessionId: workspace.remoteSessionId } : {}),
      ...(workspace.workspaceIdentity
        ? {
            memory: {
              ...options.runtimeConfig?.memory,
              workspaceIdentity: workspace.workspaceIdentity,
            },
          }
        : {}),
      // The Electron/Protocol main session, unlike the CLI/TUI, does not clearly open the model flow,
      // leading the main turn to return a generateText request; the returned SSE compatibility makes JSON parsing fail.
      modelStreaming: options.runtimeConfig?.modelStreaming ?? "on",
    },
  });
}

export function hasSessionModelProvider(
  _context: OrvletProtocolAgentServerContext,
  record: Pick<OrvletProtocolSessionRecord, "app" | "workspace">,
  providerId: string,
): boolean {
  return record.app.listModels().some((model) => model.ref.providerId === providerId);
}

async function ensureSessionModelAvailableUnlocked(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
): Promise<boolean> {
  // The stored model cannot be changed silently on Registry failure, overriding the user's choice; the failed option remains unlinked,
  // by the recovery/Composer options for extensibility and initial interception; here no other default model fact can be written.
  // Keeping the transition entry point lets the old agreement caller withdraw safely.
  void context;
  void record;
  return false;
}

export async function ensureSessionModelAvailable(
  context: OrvletProtocolAgentServerContext,
  record: OrvletProtocolSessionRecord,
): Promise<boolean> {
  return runSessionModelConfigMutation(record.app, () =>
    ensureSessionModelAvailableUnlocked(context, record),
  );
}

export function resolveSessionModelContextWindow(
  _context: OrvletProtocolAgentServerContext,
  record: Pick<OrvletProtocolSessionRecord, "app" | "workspace" | "restoredModelSelection">,
): number | undefined {
  // Missing archives leave the restore option with no related runtime, but the model identity can still be queried read-only; it must not fake 20 and thousand.
  const selection = record.app.runtime.getSessionModelSelection() ?? record.restoredModelSelection;
  const value = selection && record.app.getModelOption?.(selection)?.contextWindow;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
