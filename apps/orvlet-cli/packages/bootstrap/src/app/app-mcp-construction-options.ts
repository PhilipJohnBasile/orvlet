import { ORVLET_APPLICATION_RUN_ID_ENV, parseApplicationRunId } from "@orvlet/shared/application-run";
import { join } from "node:path";
import {
  resolveAppRuntimeConfig,
  resolveConfiguredMcpServers,
  runtimeConfigLogContext,
} from "./runtime-config.js";
import { evaluateProjectMcpGate } from "./project-mcp-gate.js";
import { loadAgentCustomization } from "./agent-customization.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

export function createAppConfiguredMcpServers(ports: AppConstructionAccessors) {
  const configResult = ports.configResult();
  const options = ports.options();
  const builtInMcpServers = ports.builtInMcpServers();
  const pluginOutcome = ports.pluginOutcome();
  const configuredForGate = resolveConfiguredMcpServers({
    configResult,
    options,
    builtInMcpServers,
    pluginMcpServers: pluginOutcome.mcpServers,
  });
  return configuredForGate;
}

export function createAppProjectMcpGateOptions(ports: AppConstructionAccessors): Parameters<typeof evaluateProjectMcpGate>[0] {
  const configuredForGate = ports.configuredForGate();
  const configResult = ports.configResult();
  const pluginOutcome = ports.pluginOutcome();
  const workingDirectory = ports.workingDirectory();
  const options = ports.options();
  return {
      servers: configuredForGate.servers,
      projectDeclarations: configResult.sources.project.mcpServers,
      userDeclarations: configResult.sources.user.mcpServers,
      pluginServers: pluginOutcome.mcpServers,
      exemptNames: [...configuredForGate.builtInNames, ...configuredForGate.inheritedNames],
      workspacePath: workingDirectory,
      ...(options.runtimeConfig?.memory?.workspaceIdentity
        ? { workspaceIdentity: options.runtimeConfig.memory.workspaceIdentity }
        : {}),
      env: options.env ?? process.env,
    };
}

export function createAppRuntimeConfigOptions(ports: AppConstructionAccessors): Parameters<typeof resolveAppRuntimeConfig>[0] {
  const cliStorageRoot = ports.cliStorageRoot();
  const configResult = ports.configResult();
  const logger = ports.logger();
  const options = ports.options();
  const persistedMode = ports.persistedMode();
  const pluginOutcome = ports.pluginOutcome();
  const builtInMcpServers = ports.builtInMcpServers();
  const pluginRuntimeFeatures = ports.pluginRuntimeFeatures();
  const orvletSubagentProfileOutcome = ports.orvletSubagentProfileOutcome();
  const subagentProfiles = ports.subagentProfiles();
  const storageRoot = ports.storageRoot();
  const workingDirectory = ports.workingDirectory();
  const projectMcpGate = ports.projectMcpGate();
  const managedRequirementsState = ports.managedRequirementsState();
  // Absent when missing or invalid: a resumed queue then holds (specs/session-auto-reconnect.md).
  const applicationRunId = parseApplicationRunId((options.env ?? process.env)[ORVLET_APPLICATION_RUN_ID_ENV]);
  return {
        cliStorageRoot,
        configResult,
        logger,
        options: applicationRunId
          ? { ...options, runtimeConfig: { ...options.runtimeConfig, applicationRunId } }
          : options,
        persistedMode,
        pluginHooks: pluginOutcome.hooks,
        pluginMcpServers: pluginOutcome.mcpServers,
        builtInMcpServers,
        pluginRuntimeFeatures,
        builtInSubagentModelSelectionOverrides:
          orvletSubagentProfileOutcome.builtInModelSelectionOverrides,
        disabledBuiltInSubagents: orvletSubagentProfileOutcome.disabledBuiltInAgents,
        subagentOutputRootDir: join(cliStorageRoot, "agents"),
        subagentProfiles,
        storageRoot,
        workingDirectory,
        workspaceIdentity: options.runtimeConfig?.memory?.workspaceIdentity,
        projectMcpGate,
        managedRequirements: managedRequirementsState.requirements,
      };
}

export function loadAppAgentCustomization(ports: AppConstructionAccessors) {
  const storageRoot = ports.storageRoot();
  const options = ports.options();
  const workingDirectory = ports.workingDirectory();
  const runtimeConfig = ports.runtimeConfig();
  const logger = ports.logger();
  return loadAgentCustomization({
        storageRoot,
        workspacePath: options.runtimeConfig?.workspacePath ?? workingDirectory,
        ...(options.runtimeConfig?.memory?.workspaceIdentity
          ? { workspaceIdentity: String(options.runtimeConfig.memory.workspaceIdentity) }
          : {}),
        ...(runtimeConfig.agentProfile ? { agentProfileId: runtimeConfig.agentProfile.id } : {}),
        env: options.env ?? process.env,
        logger,
      });
}

export function markAppRuntimeConfiguration(ports: AppConstructionAccessors) {
  const startupTimer = ports.startupTimer();
  const runtimeConfig = ports.runtimeConfig();
  const workingDirectory = ports.workingDirectory();
  startupTimer.mark("Orvlet runtime configuration resolved", {
    context: runtimeConfigLogContext(runtimeConfig, workingDirectory),
    event: "bootstrap.app.startup.runtime_config.completed",
    stage: "resolve_runtime_config",
  });
}

export function logAppManagedRequirements(ports: AppConstructionAccessors) {
  const managedRequirementsState = ports.managedRequirementsState();
  const logger = ports.logger();
  if (managedRequirementsState.error) {
    logger?.warn("Managed requirements file unusable; the least permissive requirements apply", {
      event: "bootstrap.managed_requirements.invalid",
      error: managedRequirementsState.error,
    });
  }
}

export function logAppProjectMcpGate(ports: AppConstructionAccessors) {
  const projectMcpGate = ports.projectMcpGate();
  const logger = ports.logger();
  if (projectMcpGate.blocked.size > 0) {
    logger?.info("Project MCP servers not started: folder trust or approval missing", {
      event: "bootstrap.mcp.project_servers_blocked",
      servers: [...projectMcpGate.blocked.keys()],
    });
  }
}
