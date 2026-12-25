// Host owner of config inheritance (specs/config-inheritance.md, "Ownership and delivery"):
// discovery per workspace, persisted switches and approvals, the runtime bundle and the MCP
// servers handed to tasks. Only the UI methods are registered as a service; the bundle and MCP
// resolution stay Host-internal because they carry expanded values.

import { isRemoteWorkspaceIdentity, type OrvletAgentMcpServer } from "@orvlet/shared";
import {
  configInheritanceSnapshotSchema,
  configInheritanceTargetSchema,
  configInheritanceUpdateRequestSchema,
  inheritedContextBundleSchema,
  isInheritedContextBundleEmpty,
  resolveInheritance,
  type ConfigInheritanceSnapshot,
  type ConfigInheritanceTarget,
  type InheritedContextBundle,
  type ResolvedInheritance,
} from "@orvlet/shared/config-inheritance";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import type { IConfigInheritanceService } from "./configInheritance.js";
import { discoverInheritedConfig, type DiscoveryResult } from "./discovery.js";
import { expandInheritedMcpServer } from "./mcpHandoff.js";
import {
  applyConfigInheritanceUpdate,
  readConfigInheritanceSettings,
  resolveConfigInheritanceSettingsPath,
  resolveUserHomeDirectory,
  updateConfigInheritanceSettings,
} from "./settingsStore.js";

export interface ConfigInheritanceScope {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}

export interface ConfigInheritanceHostOptions {
  env?: NodeJS.ProcessEnv;
  /** Test seam: absolute settings file path. */
  settingsPath?: string;
  /** Test seam: home folder for user-level sources. */
  homeDirectory?: string;
  now?: () => number;
  /**
   * True on a Host that runs next to a remote workspace (`desktop-attached-remote`): it owns the
   * files behind remote identities. The window's local Host leaves this false and resolves nothing
   * for a remote identity.
   */
  ownsRemoteWorkspaces?: boolean;
  /** Folder trust gate for MCP servers (specs/tool-approvals.md, "Folder trust"). */
  isFolderTrusted?: (target: ConfigInheritanceTarget) => Promise<boolean>;
}

export interface ConfigInheritanceHost {
  readonly service: IConfigInheritanceService;
  /** The runtime bundle for a session of this workspace, or undefined when there is nothing. */
  resolveRuntimeBundle(scope: ConfigInheritanceScope): Promise<InheritedContextBundle | undefined>;
  /**
   * The approved, active inherited MCP servers for a task, values expanded. `takenNames` are the
   * task's own servers; an Orvlet server with the same name wins.
   */
  resolveTaskMcpServers(
    scope: ConfigInheritanceScope,
    takenNames: readonly string[],
  ): Promise<OrvletAgentMcpServer[]>;
}

function workspaceKeyOf(target: ConfigInheritanceTarget): string {
  return target.workspaceIdentity?.trim() || target.workspacePath.replace(/[\\/]+$/u, "") || target.workspacePath;
}

function isRemoteScope(scope: ConfigInheritanceScope): boolean {
  if (scope.remoteSessionId) return true;
  const identity = scope.workspaceIdentity?.trim();
  return Boolean(identity && (identity.startsWith("remote:") || isRemoteWorkspaceIdentity(identity)));
}

export function createConfigInheritanceHost(options: ConfigInheritanceHostOptions = {}): ConfigInheritanceHost {
  const env = options.env ?? process.env;
  const settingsPath = options.settingsPath ?? resolveConfigInheritanceSettingsPath(env);
  const homeDirectory = options.homeDirectory ?? resolveUserHomeDirectory(env);
  const now = options.now ?? Date.now;
  const logger = createServiceLogger("config-inheritance");

  const assertOwned = (scope: ConfigInheritanceScope): void => {
    if (!options.ownsRemoteWorkspaces && isRemoteScope(scope)) {
      throw new Error("This Host does not hold the files of a remote workspace.");
    }
  };

  async function evaluate(target: ConfigInheritanceTarget, extraMcpNames: readonly string[] = []) {
    const [loaded, discovery, folderTrusted] = await Promise.all([
      readConfigInheritanceSettings(settingsPath),
      discoverInheritedConfig({ workspacePath: target.workspacePath, homeDirectory }),
      options.isFolderTrusted ? options.isFolderTrusted(target).catch(() => false) : Promise.resolve(true),
    ]);
    const mcpServerNames = new Map(discovery.native.mcpServerNames);
    for (const name of extraMcpNames) if (!mcpServerNames.has(name)) mcpServerNames.set(name, "this task's MCP servers");
    const workspaceKey = workspaceKeyOf(target);
    const resolved = resolveInheritance({
      items: discovery.items,
      settings: loaded.file,
      workspaceKey,
      native: { ...discovery.native, mcpServerNames },
      folderTrusted,
    });
    return { loaded, discovery, resolved, workspaceKey, folderTrusted };
  }

  function toSnapshot(evaluated: {
    loaded: { error?: string };
    discovery: DiscoveryResult;
    resolved: ResolvedInheritance;
    workspaceKey: string;
    folderTrusted: boolean;
  }): ConfigInheritanceSnapshot {
    return configInheritanceSnapshotSchema.parse({
      workspaceKey: evaluated.workspaceKey,
      sources: evaluated.resolved.sources,
      items: evaluated.resolved.items,
      diagnostics: evaluated.discovery.diagnostics.slice(0, 200).map((line) => line.slice(0, 1024)),
      ...(evaluated.loaded.error ? { settingsError: evaluated.loaded.error.slice(0, 1024) } : {}),
      settingsPath,
      folderTrusted: evaluated.folderTrusted,
    });
  }

  const service: IConfigInheritanceService = {
    async getWorkspaceInheritance(rawTarget) {
      const target = configInheritanceTargetSchema.parse(rawTarget);
      assertOwned(target);
      return toSnapshot(await evaluate(target));
    },

    async updateWorkspaceInheritance(rawRequest) {
      const request = configInheritanceUpdateRequestSchema.parse(rawRequest);
      assertOwned(request.target);
      const { update, target } = request;
      if (update.action === "approveMcpServer" || update.action === "setItemEnabled") {
        const current = await evaluate(target);
        const item = current.resolved.items.find((entry) => entry.id === update.itemId);
        if (!item) throw new Error("This item no longer exists. Rescan and try again.");
        if (update.action === "approveMcpServer") {
          if (item.kind !== "mcpServer" || !item.mcp) throw new Error("Only MCP servers can be approved.");
          if (item.mcp.sourceHash !== update.sourceHash) {
            throw new Error("The source file changed after you reviewed it. Review the server again.");
          }
        } else if (item.kind === "mcpServer" && update.enabled && item.mcp?.approvedHash !== item.mcp?.sourceHash) {
          throw new Error("Review and approve this MCP server before turning it on.");
        } else if (!item.toggleable) {
          throw new Error("This item cannot be turned on or off here.");
        }
      }
      await updateConfigInheritanceSettings(settingsPath, (file) =>
        applyConfigInheritanceUpdate(file, workspaceKeyOf(target), update, now()),
      );
      return toSnapshot(await evaluate(target));
    },
  };

  return {
    service,

    async resolveRuntimeBundle(scope) {
      if (!options.ownsRemoteWorkspaces && isRemoteScope(scope)) return undefined;
      try {
        const target = configInheritanceTargetSchema.parse({
          workspacePath: scope.workspacePath,
          ...(scope.workspaceIdentity?.trim() ? { workspaceIdentity: scope.workspaceIdentity.trim() } : {}),
        });
        const { resolved, loaded } = await evaluate(target);
        if (loaded.error) {
          logger.warn(undefined, "Config inheritance settings unreadable; using defaults", {});
        }
        const bundle = inheritedContextBundleSchema.parse(resolved.bundle);
        return isInheritedContextBundleEmpty(bundle) ? undefined : bundle;
      } catch (error) {
        // Only the error class: messages may carry paths or file text.
        logger.warn(undefined, "Config inheritance bundle could not be resolved", {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return undefined;
      }
    },

    async resolveTaskMcpServers(scope, takenNames) {
      if (!options.ownsRemoteWorkspaces && isRemoteScope(scope)) return [];
      let evaluated;
      try {
        evaluated = await evaluate(
          configInheritanceTargetSchema.parse({
            workspacePath: scope.workspacePath,
            ...(scope.workspaceIdentity?.trim() ? { workspaceIdentity: scope.workspaceIdentity.trim() } : {}),
          }),
          takenNames,
        );
      } catch (error) {
        logger.warn(undefined, "Inherited MCP servers could not be resolved", {
          errorName: error instanceof Error ? error.name : typeof error,
        });
        return [];
      }
      const added: OrvletAgentMcpServer[] = [];
      for (const item of evaluated.resolved.items) {
        if (item.kind !== "mcpServer" || item.status !== "active") continue;
        const raw = evaluated.discovery.mcpConfigs.get(item.id);
        if (!raw) continue;
        const expanded = expandInheritedMcpServer(item.name, raw, env);
        if (!expanded.ok) {
          logger.warn(undefined, "Inherited MCP server left out: a variable reference is not set", {
            server: item.name,
          });
          continue;
        }
        added.push(expanded.server);
      }
      return added;
    },
  };
}
