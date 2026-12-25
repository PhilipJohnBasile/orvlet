/**
 * Hooks barrel export
 *
 * All services and platforms access hooks from here in a unified way.
 * Components must access services through hooks, no longer directly using services.* or window.orvlet.*.
 */

// Service to the bottom
export { ServiceProvider, useServices } from "./useServices.js";
export { useBaseWorkspaceServices, useWorkspaceServices } from "./useWorkspaceServices.js";

// Platform operations
export {
  PlatformProvider,
  useConnectRemote,
  usePlatform,
  useSelectDirectory,
} from "./usePlatform.js";

// Documents Service
export { useReaddir } from "./useFileService.js";

// Document Monitoring Services
export { useWatchedReaddir } from "./useFileWatcherService.js";

// System services
export { useSystemInfo } from "./useSystemService.js";
export { useWorkspaceHomePath } from "./useWorkspaceHomePath.js";

// Terminal service
export { useTerminal } from "./useTerminalService.js";

// Settings services
export { usePlugins } from "./usePlugins.js";
export { useRecentProjects, useSettings } from "./useSettingService.js";
export { useSkills } from "./useSkills.js";

// Onboarding recording service completed (local persistence, later uploaded to server)

// Shared confirmation dialog
export { useAlertDialog } from "./useAlertDialog.js";
export { useConfirmDialog } from "./useConfirmDialog.js";

// Credential services
export { useOrvletAgentService } from "./useOrvletAgentService.js";

// Git pane
export { useGitActions } from "./useGitActions.js";
export { useGitAutoRefresh } from "./useGitAutoRefresh.js";
export { useGitRepository } from "./useGitRepository.js";
// Workspace provider configuration paths
export { useTaskNativeSessionLogFile } from "./useTaskNativeSessionLogFile.js";
export { useTaskSessionFilePath } from "./useTaskSessionFilePath.js";
