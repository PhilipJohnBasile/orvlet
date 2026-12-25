import type { IGitService, IServiceAccessor } from "@orvlet/services";
import { normalizeSshWorktreeFolder, type RemoteTarget } from "@orvlet/shared";

/**
 * The connection's Worktree folder travels with every createWorktree of that connection's projects;
 * the remote Host decides whether it is usable (specs/ssh-remote-workspaces.md, row 1919).
 */
export function withConnectionWorktreeFolder(gitService: IGitService, target?: RemoteTarget): IGitService {
  const folder = target?.kind === "ssh" ? normalizeSshWorktreeFolder(target.worktreeFolder) : undefined;
  if (!folder) return gitService;
  return new Proxy(gitService, {
    get(source, property, receiver) {
      const value = Reflect.get(source, property, receiver) as unknown;
      if (property !== "createWorktree" || typeof value !== "function") return value;
      return (params: Parameters<IGitService["createWorktree"]>[0]) =>
        (value as IGitService["createWorktree"]).call(source, { ...params, worktreesFolderOverride: folder });
    },
  });
}

export function buildRemoteWorkspaceSessionServices(
  baseServices: IServiceAccessor,
  remoteServices: IServiceAccessor,
  /**
   * The session's connection target; services that exist only on some targets follow it. Without a
   * target such a service is left out (fail closed).
   */
  target?: RemoteTarget,
): IServiceAccessor {
  return {
    ...baseServices,
    fileService: remoteServices.fileService,
    mediaPreviewService: remoteServices.mediaPreviewService,
    // Media jobs, finishing and video projects belong to the host that owns the workspace (specs/media-creation-jobs.md).
    mediaCreationService: remoteServices.mediaCreationService,
    mediaFinishingService: remoteServices.mediaFinishingService,
    videoProjectService: remoteServices.videoProjectService,
    videoStoryboardService: remoteServices.videoStoryboardService,
    // Artifact versions are stored by the host that owns the workspace (specs/artifacts.md).
    artifactService: remoteServices.artifactService,
    // Review comments are kept by the host that owns the workspace (specs/review-feedback.md).
    reviewCommentService: remoteServices.reviewCommentService,
    // Task outputs are kept by the host that owns the workspace (specs/present-deliverables.md).
    taskOutputService: remoteServices.taskOutputService,
    gitService: withConnectionWorktreeFolder(remoteServices.gitService, target),
    gitCheckpointService: remoteServices.gitCheckpointService,
    systemService: remoteServices.systemService,
    terminalService: remoteServices.terminalService,
    // Remote attachment must be uploaded from the current workspace host and have its route rewritten; the local service will
    // The desktop absolute path is in the SSH/WSL/Docker CLI, which prevents the attachment from being read.
    promptAttachmentTransferService: remoteServices.promptAttachmentTransferService,
    // Held guest requests belong to the Host that owns the shared task (row 3155), never the local one.
    collabInboxService: remoteServices.collabInboxService,
    // MCP / check plugin status via the orvletAgentService control-side app-server.
    // For SSH remote, if the local base service is used, it will take the remote MCP configuration to the local app-server for checking,
    // PATH / cwd are not the remote environment, causing sync to still show `spawn npx ENOENT`.
    orvletAgentService: remoteServices.orvletAgentService,
    orvletTaskService: remoteServices.orvletTaskService,
    orvletSessionService: remoteServices.orvletSessionService,
    fileWatcherService: remoteServices.fileWatcherService,
    // Provider/Model facts are for the target environment; do not fall back to local just because merge starts with baseServices.
    modelSelectionService: remoteServices.modelSelectionService,
    providerSettingsService: remoteServices.providerSettingsService,
    // For SSH/Docker remotes, the project's skills/plugins/commands directory is on the remote file system.
    // Previously, the local base service would take the remote workspacePath and scan it on the local machine, causing project-level capabilities to be unreadable.
    skillsService: remoteServices.skillsService,
    // Remote skill sync import must write to the SSH host's ~/.orvlet/skills.
    // If the base service is still used, the UI will show sync succeeded, but it actually writes to the local machine's ~/.orvlet/skills.
    skillSyncService: remoteServices.skillSyncService,
    // Remote MCP sync import must write to the SSH host's ~/.orvlet/cli/config.json.
    // Use the same remote service as skillSyncService here to avoid writing the remote configuration back to the local user directory.
    mcpSyncService: remoteServices.mcpSyncService,
    // Remote plugin sync writes to the SSH host's ~/.orvlet/plugins and plugins.dirs;
    // Must use the same remote service as skill/MCP; cannot use the local base service.
    pluginSyncService: remoteServices.pluginSyncService,
    pluginsService: remoteServices.pluginsService,
    // As with Page Plugin Management and pluginsService, this must access the remote side (the plugin directory is on the remote file system).
    pluginManagementService: remoteServices.pluginManagementService,
    commandsService: remoteServices.commandsService,
    // SSH/Docker Workspace hooks Declarations, confidence status, and attendance items are located in a remote file system.
    // hooksService must be covered baseServices In the local service, otherwise, the local file system will be scanned with a remote route,
    // I can’t read the distance Hook.
    // hooks Read the book ( loadHooks/saveHooks)and grantWorkspaceHookTrust All permits must be reached to the distance host.
    hooksService: remoteServices.hooksService,
    // Walkthroughs and replays read the task's own history on the Host that owns the workspace
    // (specs/task-walkthrough.md, specs/session-replay.md); the Local Host has no such session and
    // answered "Session not found" for remote tasks.
    walkthroughService: remoteServices.walkthroughService,
    replayService: remoteServices.replayService,
    // Catch me up (specs/project-briefing.md) reads the remote Host's own repository and tasks; the
    // spread Local Host copy read the remote path on this Mac and reported "not a Git repository".
    projectBriefingService: remoteServices.projectBriefingService,
    // Settings > Workspace dependencies installs and resets the pinned Node.js/Python runtimes of the
    // Host that owns the workspace (specs/workspace-dependencies-managed-runtimes-row-1019.md). The
    // spread base copy would install into the Local Host's data root for a remote workspace.
    workspaceDependenciesManagedRuntimeService: remoteServices.workspaceDependenciesManagedRuntimeService,
    // Move to runner (specs/cloud-runner-sessions.md): the window Host serves the copy only on this
    // session's own SSH connection. The local-scope proxy the spread copies would reach a channel the
    // window's own scope never registers (a 1 s channel timeout), so it is never kept: other targets
    // have no copy service at all.
    runnerHandoffService: target?.kind === "ssh" ? remoteServices.runnerHandoffService : undefined,
  };
}
