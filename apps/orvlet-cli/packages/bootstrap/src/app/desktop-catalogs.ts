// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { sameMcpServerConfig } from "@orvlet/adapters/mcp";
import type { McpServerConfig } from "@orvlet/contracts";
import type { AgentRuntime } from "@orvlet/core";
import { omitMcpServers } from "../mcp-config.js";
import { resolveAgentProfileSkillsRoot } from "../skills.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";
import type { OfficialPluginDiscoveryRoots } from "./bundled-plugins.js";
import { createDynamicMcpConfigSource, type DynamicMcpConfigSource } from "./dynamic-mcp-config.js";
import { createAppLiveSkillPort, createAppSkillCatalogRegistry } from "./dynamic-skill-catalog.js";
import { filterMcpServerMapByExtensionAllowlist, filterMcpServerMapByManagedRequirements } from "./mcp-extension-allowlist.js";
import { injectNodeReplBrowserBroker, type NodeReplBrowserBroker } from "./node-repl-browser-broker.js";
import type { ProjectMcpGate } from "./project-mcp-gate.js";
import { isAppSafeMode } from "./safe-mode.js";

type Servers = Record<string, McpServerConfig>;

// Each view releases its reference on app close. The final release closes the shared watchers.
const skillCatalogSourceRegistry = createAppSkillCatalogRegistry();

/** The app owns the watchers. Each runtime still owns its session registry and task switches. */
export async function createDesktopCatalogs(ports: AppConstructionAccessors, roots?: OfficialPluginDiscoveryRoots) {
  const options = ports.options();
  const config = ports.runtimeConfig();
  if (config.taskType !== "interactive" || config.presentationSurface !== "orvlet_desktop" ||
      config.subagentContext || config.workflowActor || options.restricted || isAppSafeMode(options)) return undefined;

  const configResult = ports.configResult();
  const logger = ports.logger();
  const common = {
    cliStorageRoot: ports.cliStorageRoot(),
    workingDirectory: ports.workingDirectory(),
    workspaceIdentity: config.workspaceIdentity?.toString() ?? config.memory?.workspaceIdentity,
    logger,
  };
  const warn = () => logger.warn("Desktop catalog refresh failed", { event: "desktop.catalog.refresh_failed" });
  const profileKey = options.mainAgentProfile?.profileHomeKey;
  const skills = configResult.config.features.skill && configResult.config.skills.enabled && !options.skillPort
    ? await createAppLiveSkillPort({
        ...common,
        options: { ...options, ...roots, runtimeConfig: config, skillCatalogSourceRegistry },
        configResult,
        pluginOutcome: ports.pluginOutcome(),
        additionalRoots: profileKey ? [resolveAgentProfileSkillsRoot(common.cliStorageRoot, profileKey)] : [],
      }).catch(() => { warn(); return undefined; })
    : undefined;

  let closed = false;
  let source: DynamicMcpConfigSource | undefined;
  let unsubscribe: (() => void) | undefined;
  return {
    skills,
    observeMcp(
      runtime: AgentRuntime,
      broker: NodeReplBrowserBroker | undefined,
      updateFacade: (servers: Servers, gate: ProjectMcpGate) => void,
    ) {
      if (!ports.mcpPort() || !config.mcp?.asyncStartup || config.mcp.enabled === false ||
          options.onlyRuntimeMcpServers || config.phoneControl?.localOnly) return;
      let previous = config.mcp.servers ?? {};
      let enabled: boolean = config.mcp.enabled ?? true;
      // The initial read closes the gap between startup configuration and watcher binding.
      // It is never on the first-answer path.
      void createDynamicMcpConfigSource({
        ...common,
        ...roots,
        pluginStorageRoot: options.pluginStorageRoot,
        userConfigPath: options.userConfigPath,
        projectConfigPath: options.projectConfigPath,
        skipProjectConfig: options.skipProjectConfig,
        skipUserConfig: options.skipUserConfig,
        appOptions: options,
        builtInMcpServers: ports.builtInMcpServers(),
        env: options.env,
      }).then((live) => {
        if (closed) { live.close(); return; }
        source = live;
        const refresh = async () => {
          const next = live.getSnapshot();
          const filtered = await filterMcpServerMapByExtensionAllowlist(next.configuredServers, {
            env: options.env, logger,
          });
          if (closed || live.getSnapshot() !== next) return;
          const allowed = filterMcpServerMapByManagedRequirements(
            filtered.servers, ports.managedRequirementsState().requirements, logger,
          );
          const configured = next.enabled ? injectNodeReplBrowserBroker(omitMcpServers(allowed, new Set()), broker) : {};
          const servers = omitMcpServers(configured, next.untrustedProjectMcpServers);
          updateFacade(configured, next.projectMcpGate);
          let changed = enabled !== next.enabled || Object.keys(servers).length !== Object.keys(previous).length;
          for (const [name, server] of Object.entries(servers)) {
            if (sameMcpServerConfig(previous[name], server)) servers[name] = previous[name]!;
            else changed = true;
          }
          if (!changed) return;
          enabled = next.enabled;
          previous = servers;
          await runtime.reconcileDesktopMcpServers(servers, enabled);
        };
        const publish = () => { void refresh().catch(warn); };
        unsubscribe = live.subscribe(publish);
        publish();
      }).catch(warn);
    },
    close() {
      if (closed) return;
      closed = true;
      unsubscribe?.();
      source?.close();
      skills?.close();
    },
  };
}
