import type { IChannelServer } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared/channels";

/** Stable denial code returned when a task-window viewer attempts a write. */
export const TASK_WINDOW_READ_ONLY_LEASE_ERROR = "WORKSPACE_READ_ONLY_LEASE";

/*
 * These are the read operations admitted on a leased task window. Keep each list explicit:
 * unlisted methods and unrecognized channels are denied before service dispatch.
 */
const readOnlyMethodsByChannel = new Map<string, ReadonlySet<string>>([
  [
    ServiceChannels.WindowController,
    new Set([
      "listTaskList",
      "subscribeControllerV4",
      "resyncControllerV4",
      "unsubscribeControllerV4",
    ]),
  ],
  [ServiceChannels.Setting, new Set(["get", "getManagedSettings", "getManagedPolicyFilePath", "getSettingsFileStatus"])],
  [ServiceChannels.TeamBoard, new Set(["getTeamBoard"])],
  // Pure reads the viewer's task view calls while it loads (found by the real Electron acceptance,
  // tests/fixtures/task-window-read-only-lease-ui.mjs). Their setters stay denied.
  [ServiceChannels.System, new Set(["info", "getProjectFolders", "getFolderTrust", "getTaskFolders"])],
  [ServiceChannels.ModelSelection, new Set(["getView"])],
  [ServiceChannels.ProviderSettings, new Set(["getView", "getOrvletEngineState"])],
  [ServiceChannels.ClientConfig, new Set(["getSnapshot"])],
  [ServiceChannels.Walkthroughs, new Set(["getWalkthrough"])],
  // Derived, read-only task evidence (specs/evidence-graph.md).
  [ServiceChannels.EvidenceGraph, new Set(["getTaskEvidence"])],
  [ServiceChannels.SettingsSync, new Set(["getFirstRunPromptState"])],
  [ServiceChannels.PullRequestWatch, new Set(["listWatches"])],
  [ServiceChannels.PluginManagement, new Set(["listPluginSurfaces"])],
  [ServiceChannels.ExternalAgents, new Set(["listAgents"])],
  [
    ServiceChannels.Evaluations,
    new Set(["listCases", "listRuns", "getRun", "listScorers", "getRunScores", "listFailurePatterns", "listExperiments", "getExperimentRun"]),
  ],
  [
    ServiceChannels.OrvletTask,
    new Set([
      "getTaskSnapshot",
      "getTaskSnapshotWithEtag",
      "getTaskSnapshotBody",
      "getTaskSnapshotRef",
      "getTaskSnapshotToolCallsSlice",
      "getTaskMeta",
      "getTaskConfigOptions",
      "getTaskModelSelection",
      "getTaskNativeSessionLogFile",
      "getModelTrajectory",
      "getTaskTokenUsage",
      "getTaskSessionFilePath",
      "listTasks",
      "listPinnedTaskIds",
      "listPinnedTasks",
      "listDeletedTaskIds",
      "listTaskList",
      "listGroupedTaskViewStructure",
      "listArchivedTasks",
      "listTaskAnnotations",
      "getTaskProviderAccount",
      "previewProjectMirrorCollections",
    ]),
  ],
  [
    ServiceChannels.OrvletAgent,
    new Set([
      "getStorageStartupState",
      "getWorkspaceRuntimeIdentity",
      "listSessions",
      "listSessionSubagents",
      "getAppUsageStats",
      "getTaskTokenUsage",
      "readSession",
      "readSessionMessages",
      "readSessionDebug",
      "readSessionEvents",
      "readLastModelRequest",
      "readProviderRateLimits",
      "checkCitations",
      "exportSessionTranscript",
      "inspectMcpServer",
      "listMcpApps",
      "readMcpAppPageResource",
      "listMcpResources",
      "readMcpAppResource",
      "getAgentRuntimeStartBlock",
      "readWorkspacePresentation",
      "listMcpServerStatuses",
      "listPlugins",
      "getPluginReferenceCatalog",
      "getSkillReferenceCatalog",
      "listSavedWorkflows",
      "getSavedWorkflow",
      "listSavedWorkflowRuns",
      "listAuditLog",
      "verifyAuditLog",
      "getProjectPermissionRules",
      "previewApprovalScope",
      "codeSearch",
      "listExtensions",
      "getPluginsOverview",
      "collectLocalRuntimeChildProcesses",
      "listAutomations",
      "listAllAutomations",
      "listAutomationRuns",
      "helloConversationV4",
      "initializeConversationV4",
      "setConnectionFlowStateV4",
      "subscribeConversationV4",
      "resyncConversationV4",
      "unsubscribeConversationV4",
      "conversationRowsRangeV4",
      "conversationPlansV4",
      "conversationWorkflowRunEventsV4",
      "conversationWorkflowRunsV4",
      "conversationWorkflowRunArtifactsV4",
      "conversationWorkflowRunArtifactDataV4",
      "conversationWorkflowRunArtifactReadV4",
      "conversationWorkflowRunWorkspaceV4",
      "conversationWorkflowRunNodeResultV4",
      "backgroundBashOutputV4",
      "conversationFileChangesV4",
      "conversationFileRewindPreviewV4",
      "conversationCheckpointsV4",
      "conversationCheckpointRestorePreviewV4",
      "conversationCheckpointFileStateV4",
      "queryConversationCommandsV4",
      "attachmentPreviewSourceV4",
      "attachmentReadV4",
      "conversationAttachmentReadV4",
      "conversationAttachmentStatV4",
      "subscribeSessionsIndexV4",
      "resyncSessionsIndexV4",
      "unsubscribeSessionsIndexV4",
      "subscribeWorkspaceConfigV4",
      "resyncWorkspaceConfigV4",
      "unsubscribeWorkspaceConfigV4",
    ]),
  ],
  [
    ServiceChannels.OrvletSession,
    new Set([
      "getWorkspaceRuntimeIdentity",
      "readWorkspacePresentation",
      "listSessions",
      "readSession",
      "readSessionMessages",
      "readSessionEvents",
    ]),
  ],
  [
    ServiceChannels.File,
    new Set([
      "searchWorkspaceFiles",
      "readdir",
      "stat",
      "checkFilesExist",
      "resolvePath",
      "readTextFile",
      "readMediaPreview",
      "readFileRange",
      "readBinaryPreview",
      "listWorkspaceFilesLength",
      "listWorkspaceFilesRange",
      "readWorkspaceFileSearchIgnore",
      "readWorkspaceTextFile",
      "findInWorkspaceFiles",
      "cancelWorkspaceFind",
      "cancelWorkspaceTextFilter",
    ]),
  ],
  [
    ServiceChannels.Terminal,
    new Set([
      "listBackgroundTerminals",
      "getBackgroundTerminalStatus",
      "listAvailableShells",
      "validateShellPath",
      "evaluateOsc52ClipboardConsent",
      "listOsc52HostConsents",
    ]),
  ],
  [
    ServiceChannels.Git,
    new Set([
      "getRepositorySummary",
      "getWorkspaceRepositoryInfo",
      "getLocalBranches",
      "getCommitGraph",
      "getReflog",
      "getHeadCommit",
      "listTagRemotes",
      "getStashes",
      "getConflictPreviewTargets",
      "previewBranchConflicts",
      "getStashPreview",
      "getChanges",
      "getIgnoredPaths",
      "getDiff",
      "getBranchComparison",
      "getRevisionReviewDiff",
      "getReviewBranchCommits",
      "getRemoteOrigins",
      "resolveReviewCommit",
      "getGitInstructions",
      "getRepositoryTrust",
      "getIdentity",
      "refresh",
      "getDiffHunks",
      "getBlame",
      "getConflictState",
      "getConflictFile",
      "listWorktrees",
      "readWorktreeInclude",
      "getParkedWorktree",
      "listWorktreeCleanupCandidates",
      "getBaseSyncState",
      "getGitHubStatus",
      "getPullRequest",
      "getPullRequestChecks",
      "getPullRequestComments",
      "getFailingChecksDraft",
      "getAutoCommit",
      "listPullRequests",
      "getImageDiff",
      "getCloneStatus",
      "getDefaultRepositorySearchFolders",
      "findRepositories",
      "getGitLabMergeRequestForCurrentBranch",
      "forgeListHosts",
      "forgeHostStatus",
      "forgeReferenceSuggestions",
      "forgeRepository",
      "forgeListPullRequests",
      "forgeGetPullRequest",
      "forgeGetChecks",
      "viewGitLabMergeRequestByUrl",
      "getIssueRepository",
      "listIssues",
      "previewIssue",
      "getGraphRefs",
      "getBranchDivergence",
      "getInteractiveRebaseState",
      "getCommitHunks",
      "previewCherryPick",
      "getUndoJournal",
      "listSubmodules",
      "reviewSubmodulePointer",
      "getLfsOverview",
      "listLfsLocks",
      "planCommitSplit",
      "getBranchStackState",
      "previewBranchStackRestack",
    ]),
  ],
  [ServiceChannels.GitCheckpoint, new Set(["diffCheckpoints"])],
  [
    ServiceChannels.Environments,
    new Set([
      "getProjectEnvironment",
      "detectDevServers",
      "listRuns",
      "getRunOutput",
      "getAgentContextHint",
    ]),
  ],
  [ServiceChannels.ProjectKnowledge, new Set(["getProjectKnowledge", "getAlwaysInstructions"])],
  [ServiceChannels.ReviewComments, new Set(["list", "elementSnapshot", "resolveElements"])],
  [ServiceChannels.TaskOutputs, new Set(["listTaskOutputs", "searchOutputs", "listTaskScratch", "previewProjectStatePurge", "listStorageDatabases"])],
  [ServiceChannels.Publishing, new Set(["listDestinations", "suggestFolders", "listPublications"])],
  [
    ServiceChannels.Artifacts,
    new Set([
      "listArtifacts",
      "listVersions",
      "readVersion",
      "readThumbnail",
      "readLiveArtifact",
      "liveArtifactState",
    ]),
  ],
  [
    ServiceChannels.Attempts,
    new Set([
      "listAttemptSets",
      "getAttemptSet",
      "compareAttemptSet",
      "previewApply",
      "detectBoostChecks",
    ]),
  ],
  [ServiceChannels.OutputStyles, new Set(["listOutputStyles", "getTaskOutputStyle"])],
  [ServiceChannels.Learning, new Set(["getLearnerProfile", "listDecks", "getDeck", "listPlans", "getPlan", "preparePlanExport", "readProjectImage", "describeMapTilePack", "readMapTile"])],
  [
    ServiceChannels.Recipes,
    new Set(["listRecipes", "draftFromTask", "describeCheckSandbox", "listRuns"]),
  ],
  [ServiceChannels.TaskLoops, new Set(["listLoops", "describeCheck"])],
  [
    ServiceChannels.Knowledge,
    new Set(["listCollections", "inspect", "search", "searchForMcpBridge", "getRetrievalSettings", "listMacSources"]),
  ],
  [ServiceChannels.Memory, new Set(["listProjectMemories", "readProjectMemoryFile", "reviewProjectMemory"])],
  [ServiceChannels.Hooks, new Set(["loadHooks"])],
  [ServiceChannels.Commands, new Set(["list", "getPrimaryUserCommandsDirectory"])],
  [ServiceChannels.TerminalWorkbench, new Set(["listBookmarks", "listWorkflows", "listClips"])],
  [ServiceChannels.TerminalHandoffs, new Set(["list"])],
  [ServiceChannels.AgentLaunchers, new Set(["list", "previewSetup", "listTerminalAgents"])],
  [ServiceChannels.LanguageServers, new Set(["listServers", "checkVersion"])],
  [ServiceChannels.Skills, new Set(["getMcpDependencies", "list", "buildPromptContext"])],
  [ServiceChannels.DebugWorkbench, new Set(["listAdapters", "getState", "scopes", "variables"])],
  [ServiceChannels.TestExplorer, new Set(["getState"])],
  [ServiceChannels.WorkspaceTasks, new Set(["getState"])],
  [
    ServiceChannels.RemoteFiles,
    new Set([
      "listEndpoints",
      "listSessions",
      "homePath",
      "moshAvailability",
      "listDirectory",
      "listTransfers",
      "previewSync",
      "listSyncJobs",
      "getPublishingMapping",
      "listPublishQueue",
      "previewBatchRename",
      "listPortForwards",
      "exportProfiles",
      "readProfiles",
    ]),
  ],
]);

// Every current ServiceChannels entry has a deny-all policy unless its read methods are
// explicitly listed above. Future channels remain denied by default.
for (const channelName of Object.values(ServiceChannels)) {
  if (!readOnlyMethodsByChannel.has(channelName)) readOnlyMethodsByChannel.set(channelName, new Set());
}

/*
 * Reads of workspace-scoped settings: a lease reads only its own task's local workspace. A call
 * without a workspace (the global view) or for another workspace is refused, as is every call
 * when Main did not name the leased workspace.
 */
const workspaceScopedReads = new Map<string, ReadonlySet<string>>([
  [ServiceChannels.Git, new Set(["forgeReferenceSuggestions"])],
  [ServiceChannels.System, new Set(["getProjectFolders", "getFolderTrust", "getTaskFolders"])],
  [ServiceChannels.PullRequestWatch, new Set(["listWatches"])],
]);

function workspaceScopedReadAllowed(
  channelName: string,
  method: string,
  arg: unknown,
  leased: string | undefined,
): boolean {
  if (!workspaceScopedReads.get(channelName)?.has(method)) return true;
  if (!leased || typeof arg !== "object" || arg === null) return false;
  const { workspacePath, workspaceIdentity } = arg as { workspacePath?: unknown; workspaceIdentity?: unknown };
  const identity = typeof workspaceIdentity === "string" ? workspaceIdentity.trim() : "";
  if (method === "getTaskFolders" && workspacePath !== leased) return false;
  return (identity || (typeof workspacePath === "string" ? workspacePath : "")) === leased;
}

/** A path-free reason for a scoped refusal, safe to log. */
function scopedRefusalReason(arg: unknown, leased: string | undefined): string {
  if (!leased) return "no leased project";
  const value = typeof arg === "object" && arg !== null ? (arg as { workspacePath?: unknown; workspaceIdentity?: unknown }) : {};
  if (typeof value.workspaceIdentity === "string" && value.workspaceIdentity.trim()) return "another workspace identity";
  if (typeof value.workspacePath !== "string" || !value.workspacePath) return "no project named";
  return "another project";
}

/** Decorates every service registration so task-window leases fail closed for unlisted calls. */
export function createTaskWindowReadOnlyLeaseChannelServer<TContext>(
  server: IChannelServer<TContext>,
  lease: { workspacePath?: string | undefined } = {},
): IChannelServer<TContext> & { ready(): void } {
  return {
    registerChannel(channelName, channel) {
      const allowed = readOnlyMethodsByChannel.get(channelName);
      server.registerChannel(channelName, {
        call(ctx, method, arg, cancellationToken) {
          const scopedRefusal = allowed?.has(method) && !workspaceScopedReadAllowed(channelName, method, arg, lease.workspacePath);
          if (!allowed?.has(method) || scopedRefusal) {
            const error = new Error(
              scopedRefusal
                ? `This task window can read settings of its own project only (${scopedRefusalReason(arg, lease.workspacePath)}).`
                : "This task window has read-only access.",
            ) as Error & {
              code: string;
              status: number;
            };
            error.code = TASK_WINDOW_READ_ONLY_LEASE_ERROR;
            error.status = 403;
            return Promise.reject(error);
          }
          return channel.call(ctx, method, arg, cancellationToken);
        },
        listen(ctx, event, arg) {
          return channel.listen(ctx, event, arg);
        },
      });
    },
    ready(): void {
      server.ready?.();
    },
  };
}
