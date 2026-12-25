export {
  DEFAULT_DISCOVERY_MAX_DEPTH,
  DEFAULT_DISCOVERY_MAX_RESULTS,
  DEFAULT_DISCOVERY_MAX_VISITED,
  MAX_DISCOVERY_DEPTH,
  MAX_DISCOVERY_VISITED,
  commonDirectoryAncestor,
  discoverProjectRepositories,
  inspectGitDirectoryMarker,
  linkPlainProjectEntries,
  mapRepositoryToWorktreePath,
  parseCodeWorkspaceSuggestions,
  parseGitmodulesRelativePaths,
  stripJsoncCommentsAndTrailingCommas,
  type DiscoverProjectRepositoriesOptions,
  type ParseCodeWorkspaceSuggestionsOptions,
} from "./workspaceFolderDiscovery.js";

export {
  TASK_FOLDERS_STORE_FILE_NAME,
  TaskFolderStoreError,
  createTaskFolderStore,
  type TaskFolderStore,
  type TaskFolderStoreOptions,
} from "./taskFolderStore.js";

export {
  TaskFolderError,
  WorktreeLayoutApprovalError,
  attachRepositoryToTaskFolder,
  createTaskFolder,
  createTaskFoldersManager,
  restoreMissingTaskFolderWorktrees,
  rewindTaskFolder,
  runWorktreeLayout,
  type AttachRepositoryToTaskFolderRequest,
  type RestoreMissingTaskFolderWorktreesRequest,
  type RestoreMissingTaskFolderWorktreesResult,
  type RewindTaskFolderRequest,
  type RunWorktreeLayoutRequest,
  type RunWorktreeLayoutResult,
  type TaskFoldersDeps,
  type TaskFoldersManager,
} from "./taskFolders.js";
