import { filterMcpServerMapByExtensionAllowlist } from "../app/mcp-extension-allowlist.js";
import { createConfig, resolvePath } from "@orvlet/adapters/config";
import type { Logger, McpConnectionSnapshot, McpPort, McpServerStatus } from "@orvlet/contracts";
import {
  orvletMcpListParamsSchema,
  orvletMcpListResultSchema,
  type OrvletMcpListResult,
} from "@orvlet/shared";
import { listMcpServerStatuses, omitMcpServers } from "../mcp-config.js";
import { StartupTimer, startupNow } from "../startup-logging.js";
import { getCliStorageRoot } from "../app/paths.js";
import { resolveStartupPlugins } from "../app/startup-marks.js";
import { protocolMcpServersToRuntimeMcpConfig } from "./protocol-mcp-config.js";
import { evaluateProjectMcpGate } from "../app/project-mcp-gate.js";
import { parseParams, type OrvletProtocolAgentServerContext } from "./server-types.js";

const noopLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  child: () => noopLogger,
};

const MCP_OAUTH_AUTHORIZATION_STATUS_WAIT_MS = 5_000;
const MCP_OAUTH_AUTHORIZATION_STATUS_POLL_MS = 100;

export async function listMcpServers(
  context: OrvletProtocolAgentServerContext,
  rawParams: unknown,
): Promise<OrvletMcpListResult> {
  const params = parseParams(orvletMcpListParamsSchema, rawParams);
  const workingDirectory = params.workspace.workspacePath;
  const configResult = createConfig({
    env: context.deps.env,
    workingDirectory,
    ...(params.workspace.workspaceIdentity ? { workspaceIdentity: params.workspace.workspaceIdentity } : {}),
  });
  const cliStorageRoot = getCliStorageRoot(resolvePath(configResult.config.storage.dir));
  const startupTimer = new StartupTimer(
    context.logger ?? noopLogger,
    {
      module: "bootstrap.orvlet_protocol.mcp",
      workspaceKey: params.workspace.workspaceKey,
      workspacePath: params.workspace.workspacePath,
    },
    startupNow(),
  );
  const pluginOutcome = resolveStartupPlugins({
    cliStorageRoot,
    configResult,
    env: context.deps.env,
    logger: context.logger,
    options: {},
    startupTimer,
    workingDirectory,
  });
  const explicitMcpServersProvided = params.mcpServers !== undefined;
  const explicitRuntimeMcp = protocolMcpServersToRuntimeMcpConfig(params.mcpServers);
  const assembledMcpServers = {
    ...pluginOutcome.mcpServers,
    // Localization of the page MCP The list is desktop main Analysis `.orvlet` / `.agents` fallback,
    // session runtime also uses this group via params.mcpServers. mcp/list no longer just agent createConfig,
    // otherwise the `.agents` fallback is missing a status snapshot and was marked wrong in red in the UI.
    ...(explicitMcpServersProvided
      ? (explicitRuntimeMcp?.servers ?? {})
      : configResult.config.mcp.servers),
  };
  // The extension allowlist blocks servers before any status probe connects them
  // (specs/extension-allowlist.md).
  const { servers: configuredMcpServers } = await filterMcpServerMapByExtensionAllowlist(assembledMcpServers, {
    env: context.deps.env,
    ...(context.logger ? { logger: context.logger } : {}),
  });
  // specs/tool-approvals.md "Project MCP servers": Settings → MCP never starts a project server
  // that the folder's trust and the user's approval do not allow; it reports it with what to approve.
  const projectMcpGate = await evaluateProjectMcpGate({
    servers: configuredMcpServers,
    projectDeclarations: configResult.sources.project.mcpServers,
    userDeclarations: configResult.sources.user.mcpServers,
    pluginServers: pluginOutcome.mcpServers,
    workspacePath: workingDirectory,
    ...(params.workspace.workspaceIdentity ? { workspaceIdentity: params.workspace.workspaceIdentity } : {}),
    env: context.deps.env ?? process.env,
  });
  const untrustedProjectMcpServers = new Set<string>(projectMcpGate.blocked.keys());
  const mcpPort = context.deps.mcpPort;
  if (mcpPort) {
    if (params.mode === "status") {
      // The OAuth query only needs to read the current mode of operation, pending.
      // Replacing connectConfiguredServers interrupts unlisted MCP servers.
      // The status process is shared by every workspace: answer only for this one's servers.
      // A same-named server of another workspace lends nothing: compare the live configuration.
      const liveConfigs = mcpPort.liveConfigs ? await mcpPort.liveConfigs() : undefined;
      const statuses = await listMcpServerStatuses(mcpPort, configuredMcpServers, projectMcpGate, {
        includeUnconfiguredLive: false,
        ...(liveConfigs ? { liveConfigs } : {}),
      });
      return orvletMcpListResultSchema.parse({ statuses });
    }

    // The OAuth query has been split by mode=status; default/connect must continue to implement replace convergence,
    // Otherwise, when permission is granted for one server, adding/removing and stale MCP cleanup will be skipped.
    // The default/connect module service sets the page up for this kind of "re-detection" requirement, whereas mcpPort stays at the process level
    // `protocol-settings` lease; without carrying revalidate, a connecting pool will fall back to the old entry and return the old picture,
    // A stopped HTTP MCP will always show as connected (see adapters/src/mcp/pool.ts revalidateEntry).
    const connectPromise = mcpPort.connectConfiguredServers(
      omitMcpServers(configuredMcpServers, untrustedProjectMcpServers),
      {
        revalidate: true,
        workingDirectory,
      },
    );
    const pendingAuthorizationSnapshot = await waitForOAuthAuthorizationSnapshot(
      mcpPort,
      connectPromise,
    );
    if (pendingAuthorizationSnapshot) {
      void connectPromise.catch((error) => {
        context.logger?.warn("MCP background authorization connection failed", {
          error: error instanceof Error ? error.message : String(error),
          event: "mcp.authorization.background.failed",
          workspaceKey: params.workspace.workspaceKey,
          workspacePath: params.workspace.workspacePath,
        });
      });
      return orvletMcpListResultSchema.parse({
        statuses: pendingAuthorizationSnapshot.statuses,
      });
    }

    await connectPromise;
  }
  const statuses = await listMcpServerStatuses(mcpPort, configuredMcpServers, projectMcpGate);
  return orvletMcpListResultSchema.parse({ statuses });
}

async function waitForOAuthAuthorizationSnapshot(
  mcpPort: McpPort,
  connectPromise: Promise<McpConnectionSnapshot>,
): Promise<McpConnectionSnapshot | undefined> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < MCP_OAUTH_AUTHORIZATION_STATUS_WAIT_MS) {
    const race = await Promise.race([
      connectPromise.then(
        (snapshot) => ({ kind: "completed" as const, snapshot }),
        (error: unknown) => ({ kind: "failed" as const, error }),
      ),
      delay(MCP_OAUTH_AUTHORIZATION_STATUS_POLL_MS).then(() => ({ kind: "poll" as const })),
    ]);

    if (race.kind === "completed") {
      return undefined;
    }
    if (race.kind === "failed") {
      throw race.error;
    }

    const statuses = await mcpPort.status();
    if (hasPendingOAuthAuthorization(statuses)) {
      return {
        statuses,
        tools: await mcpPort.listTools(),
      };
    }
  }

  return undefined;
}

function hasPendingOAuthAuthorization(statuses: Record<string, McpServerStatus>): boolean {
  return Object.values(statuses).some((status) => Boolean(status.authorization?.authorizationUrl));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
