import { NodeExecutionAdapterTerminals } from "./node-execution-adapter-terminals.js";
import type { NodeExecutionAdapterOptions } from "./execution-adapter-types.js";
import type { ExecutionPort } from "@orvlet/contracts";
import type { CommandSandboxScope, CommandSandboxState } from "@orvlet/shared/command-sandbox";
import type { ProjectFoldersState } from "@orvlet/shared/project-folders";

export class NodeExecutionAdapter extends NodeExecutionAdapterTerminals implements ExecutionPort {
  /** Effective command sandbox state for a workspace (specs/command-sandbox.md). */
  async resolveCommandSandbox(scope: CommandSandboxScope): Promise<CommandSandboxState> {
    const [state, folders] = await Promise.all([
      this.commandSandboxStore.resolve(scope),
      this.projectFoldersStore.resolve(scope),
    ]);
    return folders.folders.length > 0 ? { ...state, projectFolders: folders.folders } : state;
  }

  /** Usable additional folders of the workspace's project (specs/multi-folder-projects.md). */
  async resolveProjectFolders(scope: CommandSandboxScope): Promise<ProjectFoldersState> {
    return this.projectFoldersStore.resolve(scope);
  }
}

export function createNodeExecutionAdapter(
  options: NodeExecutionAdapterOptions = {},
): ExecutionPort {
  return new NodeExecutionAdapter(options);
}
