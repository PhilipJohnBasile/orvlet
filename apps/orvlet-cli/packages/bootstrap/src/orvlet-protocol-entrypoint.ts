import { join } from "node:path";
import { createImportedSessionRefresher } from "./imported-session-refresh.js";
import { createConfig } from "@orvlet/adapters/config";
import { createNodeModelSelectionFacade } from "@orvlet/provider-node";
import { createNodeLoggerFactory } from "@orvlet/adapters/logging";
import {
  createInMemoryMcpToolCatalog,
  createMcpAdapterConnectionPool,
  createMcpTelemetryTracker,
  type McpConnectionPool,
  type McpTelemetryTracker,
} from "@orvlet/adapters/mcp";
import type { SqliteSessionStore } from "@orvlet/adapters/storage";
import { traceContextToLogContext, createRootTraceContext } from "@orvlet/contracts";
import type { Logger, McpPort, ModelSelection } from "@orvlet/contracts";
import { ORVLET_ENGINE_PLACEHOLDER_BASE_URL, ORVLET_ENGINE_TEMPLATE_ID } from "@orvlet/shared/orvlet-engine";
import { MEMORY_LEASE_HOST_ENV, normalizeMemoryLeaseBaseUrl } from "@orvlet/shared/memory-lease-broker";
import type { ModelRoleDefaults } from "@orvlet/shared/model-selection";
import type {
  PredictiveOutcomeHistory,
  PredictiveOutcomeRecord,
  PredictiveRoutingSetting,
} from "@orvlet/shared/predictive-routing";
import type { EscalationRuntimePort } from "@orvlet/shared/escalation-classifier";
import { createEscalationRuntimePort, createEscalationStore, defaultEscalationDir } from "@orvlet/shared/escalation-classifier-node";
import { withRuntimeQualificationRegistry } from "@orvlet/shared/qualification-receipt-node";
import type { PresentationSurface } from "@orvlet/core";
import type { RunOrvletProtocolAgentOptions, OrvletAppOptions } from "./app/types.js";
import { createOrvletApp } from "./app/create-app.js";
import {
  createNodeReplBrowserBroker,
  type NodeReplBrowserBroker,
} from "./app/node-repl-browser-broker.js";
import {
  openProtocolStartupStorage,
  prepareProtocolStartupStorage,
} from "./orvlet-protocol/storage-startup.js";
import { closeSessionStore, getSessionDbPath } from "./app/session-store.js";
import {
  resolveTemporarySessionStorageRoot,
  sweepTemporarySessions,
} from "./orvlet-protocol/temporary-sessions.js";
import { startProcessProviderRegistryRuntime } from "./app/process-provider-registry-runtime.js";
import { scheduleStartupLogRetentionCleanup } from "./log-retention.js";
import { StartupTimer, startupNow } from "./startup-logging.js";
import { installOrvletProtocolAiSdkWarningLogger } from "./orvlet-protocol/ai-sdk-warning-logger.js";
import { OrvletProtocolAgentServer } from "./orvlet-protocol/server.js";
import { OrvletProtocolNdjsonConnection } from "./orvlet-protocol/transport.js";
import { cleanupProtocolRuntime } from "./orvlet-protocol/runtime-cleanup.js";
import {
  startProtocolPeriodicMaintenance,
  type ProtocolPeriodicMaintenance,
} from "./orvlet-protocol/periodic-maintenance.js";
import { acquireProtocolStartupResource } from "./orvlet-protocol/startup-resource.js";

function applyProtocolPresentationSurface(
  options: Omit<OrvletAppOptions, "providerRegistry">,
  presentationSurface: PresentationSurface,
): Omit<OrvletAppOptions, "providerRegistry"> {
  // Only an interactive desktop session can take another turn as new tools become ready.
  // The Host can omit explicit servers when the runtime should use its approved file configuration.
  const background = presentationSurface === "orvlet_desktop" && options.runtimeConfig?.taskType === "interactive";
  return {
    ...options,
    runtimeConfig: {
      ...options.runtimeConfig,
      presentationSurface,
      ...(background ? { mcp: { asyncStartup: true, ...options.runtimeConfig?.mcp } } : {}),
    },
  };
}

/**
 * At the process level: once the Registry is ready, the Environment model is now the source of truth.
 *
 * The previous workspace snapshot no longer participates in Provider and Model execution.
 */
function applyProtocolProviderRegistry(
  options: Omit<OrvletAppOptions, "providerRegistry">,
  providerRegistry: OrvletAppOptions["providerRegistry"],
  configuredDefaultModelSelection?: ModelSelection,
): OrvletAppOptions {
  return {
    ...options,
    providerRegistry,
    ...(configuredDefaultModelSelection ? { configuredDefaultModelSelection } : {}),
  };
}

async function readProtocolPredictiveRouting(
  repository: {
    readPredictiveRouting(): Promise<PredictiveRoutingSetting | undefined>;
    readPredictiveOutcomeHistory(): Promise<PredictiveOutcomeHistory>;
    recordPredictiveOutcome(record: PredictiveOutcomeRecord): Promise<unknown>;
  },
  logger: Pick<Logger, "warn">,
  env: NodeJS.ProcessEnv | undefined,
): Promise<{
  predictiveRouting?: PredictiveRoutingSetting;
  predictiveOutcomeHistory?: PredictiveOutcomeHistory;
  predictiveOutcomeRecorder?: (record: PredictiveOutcomeRecord) => Promise<void>;
  escalationClassifier?: EscalationRuntimePort;
}> {
  try {
    const setting = await repository.readPredictiveRouting();
    // Runtime qualification receipts (row 1595) load only when the setting is on; invalid or
    // stale receipts contribute nothing, so an enabled setting with no fresh receipt still
    // falls back to the task's model exactly as an empty inline registry does.
    const predictiveRouting = await withRuntimeQualificationRegistry(setting, { env });
    if (!predictiveRouting?.enabled) return predictiveRouting ? { predictiveRouting } : {};
    // Outcome history (row 1595) reads only when the setting is on; off stays untouched.
    const predictiveOutcomeHistory = await repository.readPredictiveOutcomeHistory();
    return {
      predictiveRouting,
      predictiveOutcomeHistory,
      predictiveOutcomeRecorder: async (record) => {
        await repository.recordPredictiveOutcome(record);
      },
      // Row 1717: the local decision log and classifier, only while the setting is on.
      escalationClassifier: createEscalationRuntimePort(createEscalationStore(defaultEscalationDir(env ?? process.env))),
    };
  } catch (error) {
    // Unreadable settings keep predictive routing off; they never block a session.
    logger.warn("Predictive routing setting could not be read; it stays off", {
      event: "predictive_routing.read_failed",
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

async function readProtocolModelRoleDefaults(
  repository: { readRoleDefaults(): Promise<ModelRoleDefaults> },
  logger: Pick<Logger, "warn">,
): Promise<{ modelRoleDefaults?: ModelRoleDefaults }> {
  try {
    const modelRoleDefaults = await repository.readRoleDefaults();
    return Object.keys(modelRoleDefaults).length > 0 ? { modelRoleDefaults } : {};
  } catch (error) {
    // Unreadable settings keep the session-model behavior; they never block a session.
    logger.warn("Role default models could not be read; the session model is used", {
      event: "model_role_default.read_failed",
      error: error instanceof Error ? error.message : String(error),
    });
    return {};
  }
}

export async function runOrvletProtocolAgent(
  options: RunOrvletProtocolAgentOptions = {},
): Promise<void> {
  if (options.prepareStorageOnly) {
    const config = createConfig({ env: options.env });
    await prepareProtocolStartupStorage({
      dbPath: getSessionDbPath(config, options.cwd),
      input: options.input ?? process.stdin,
      output: options.output ?? process.stdout,
    });
    return;
  }
  const startupStartedAt = startupNow();
  const presentationSurface = options.presentationSurface ?? "terminal";
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const loggerFactory = createNodeLoggerFactory({ env: options.env });
  const traceContext = createRootTraceContext({
    attributes: {
      entrypoint: "orvlet_protocol",
    },
  });
  const logger = loggerFactory.createLogger("orvlet").child({
    ...traceContextToLogContext(traceContext),
    module: "bootstrap.orvlet_protocol",
  });
  installOrvletProtocolAiSdkWarningLogger(logger);
  const startupTimer = new StartupTimer(
    logger,
    {
      ...traceContextToLogContext(traceContext),
      module: "bootstrap.orvlet_protocol",
      startupKind: "orvlet_protocol_agent",
    },
    startupStartedAt,
  );
  startupTimer.start("Orvlet Protocol agent startup started", {
    context: { version: options.version },
    event: "orvlet_protocol.startup.started",
    stage: "start",
  });

  let sessionStore: SqliteSessionStore | undefined;
  let serverForCleanup: OrvletProtocolAgentServer | undefined;
  let nodeReplBrowserBroker: NodeReplBrowserBroker | undefined;
  let mcpConnectionPool: McpConnectionPool | undefined;
  let mcpPort: McpPort | undefined;
  let mcpTelemetryTracker: McpTelemetryTracker | undefined;
  let periodicMaintenance: ProtocolPeriodicMaintenance | undefined;
  let providerRegistryRuntime:
    | Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>
    | undefined;
  try {
    // The database is prepared before the account Registry and remote surveillance; do not mix waiting on remote materials into the migration gate prohibition.
    const configResult = createConfig({ env: options.env });
    sessionStore = await acquireProtocolStartupResource({
      signal: options.lifecycle?.signal,
      logger,
      disposeLate: (store) => closeSessionStore(store),
      create: () =>
        openProtocolStartupStorage({
          dbPath: getSessionDbPath(configResult),
          output,
          onProgress: (progress) =>
            logger.info("SQLite startup state", {
              event: "orvlet_protocol.startup.storage_state",
              ...progress,
            }),
        }),
    });
    const runtimeEnv = options.env ?? process.env;
    // Temporary chats whose agent process is gone (crash, forced quit) are purged before anything
    // can list them (specs/temporary-chat.md).
    await sweepTemporarySessions(
      {
        cliStorageRoot: resolveTemporarySessionStorageRoot(options.env),
        sessionStore,
        logger,
      },
      "orphaned",
    ).catch(() => 0);
    options.lifecycle?.signal.throwIfAborted();
    providerRegistryRuntime = await acquireProtocolStartupResource({
      signal: options.lifecycle?.signal,
      logger,
      create: () => startProcessProviderRegistryRuntime(runtimeEnv),
      disposeLate: (runtime) => runtime.dispose(),
    });
    options.lifecycle?.signal.throwIfAborted();
    logger.info("Worker Provider Registry Ready to", {
      configRevision: providerRegistryRuntime.snapshot.sourceRevisions.config,
      event: "orvlet_protocol.provider_registry.ready",
      module: "bootstrap.orvlet_protocol",
      providerCount: providerRegistryRuntime.snapshot.registry.providers.length,
    });
    mcpTelemetryTracker =
      configResult.config.features.mcp === false
        ? undefined
        : createMcpTelemetryTracker({
            idSalt: String(traceContext.traceId),
          });
    mcpConnectionPool =
      configResult.config.features.mcp === false
        ? undefined
        : createMcpAdapterConnectionPool({
            clientVersion: options.version ?? "0.0.0",
            toolCatalogCache: createInMemoryMcpToolCatalog({ env: options.env, network: configResult.config.network }),
            env: options.env,
            logger,
            // Same file as the sessions' adapters, so a Settings re-approval holds in the next session.
            definitionLedgerPath: join(resolveTemporarySessionStorageRoot(options.env), "mcp-definition-ledger.json"),
            network: {
              httpProxy: configResult.config.network.httpProxy,
              noProxy: configResult.config.network.noProxy,
              caCertFile: configResult.config.network.caCertFile,
            },
            telemetry: mcpTelemetryTracker,
            workingDirectory: options.cwd,
          });
    mcpPort = mcpConnectionPool?.acquireLease({ leaseId: "protocol-settings" });
    const activeProviderRegistryRuntime = providerRegistryRuntime;
    const modelSelectionFacade = createNodeModelSelectionFacade(
      activeProviderRegistryRuntime.runtime.registryService,
    );
    options.lifecycle?.signal.throwIfAborted();
    const server = (serverForCleanup = new OrvletProtocolAgentServer({
      createOrvletApp: async (appOptions = {}) =>
        createOrvletApp({
          // Role defaults are read per app so a Settings change reaches the next new or resumed session.
          ...(await readProtocolModelRoleDefaults(
            activeProviderRegistryRuntime.modelSelectionConfigRepository,
            logger,
          )),
          ...(await readProtocolPredictiveRouting(
            activeProviderRegistryRuntime.modelSelectionConfigRepository,
            logger,
            options.env,
          )),
          ...applyProtocolProviderRegistry(
            applyProtocolPresentationSurface(appOptions, presentationSurface),
            activeProviderRegistryRuntime.runtime.registryService,
            activeProviderRegistryRuntime.configuredDefaultModelSelection,
          ),
          // read-only; snapshots are already applied in the same process; no separate sub-task Host RPC, and ModelFactory does not change the model there.
          resolveEffectiveModelSelection: (selection) => {
            const view = modelSelectionFacade.getView(undefined, undefined, { selection });
            return {
              effectiveSelection: view.effectiveSelection ?? null,
              selectionIssue: view.selectionIssue,
            };
          },
          env: {
            ...runtimeEnv,
            ...appOptions.env,
          },
          ...(nodeReplBrowserBroker ? { nodeReplBrowserBroker } : {}),
          ...(mcpConnectionPool
            ? {
                mcpPortFactory: () =>
                  mcpConnectionPool!.acquireLease({
                    leaseId: appOptions.sessionId,
                    sessionId: appOptions.sessionId,
                  }),
              }
            : {}),
          sourceTitle: "electron",
        }),
      cwd: options.cwd,
      env: options.env,
      loggerFactory,
      mcpPort,
      mcpTelemetry: mcpTelemetryTracker,
      sessionStore,
      ...(options.readCursorImportSource && sessionStore
        ? {
            refreshImportedSession: createImportedSessionRefresher(
              sessionStore,
              options.readCursorImportSource,
              options.env ?? process.env,
            ),
          }
        : {}),
      requiresProviderRequestAuth: ({ providerId, modelId }) => {
        const registry = activeProviderRegistryRuntime.runtime.registryService;
        const provider = registry.getProvider(providerId);
        if (!registry.getModel(providerId, modelId) || !provider) return false;
        // The Orvlet Engine's endpoint and token come from the Host for every request
        // (specs/orvlet-engine.md, "Provider binding").
        return Boolean(
          provider.config.access.credentialRef ||
            // Helper, AWS and Google ADC credentials are resolved by the Host for every request
            // (specs/cloud-provider-credentials.md).
            provider.config.access.credentialSource ||
            // A local endpoint pool picks the endpoint per request on the Host, keyless or not
            // (specs/ollama-endpoint-pools.md, "Pool routing").
            (provider.config.access.endpointPool?.providerIds.length ?? 0) > 0 ||
            provider.templateId === ORVLET_ENGINE_TEMPLATE_ID ||
            provider.config.api.baseUrl === ORVLET_ENGINE_PLACEHOLDER_BASE_URL ||
            // A model server on this Mac takes its unified-memory lease from the Host before each
            // request when the user enrolled it (specs/unified-memory-lease-broker.md, "Host path");
            // only a Host that runs the broker says so when it starts this agent.
            ((options.env ?? process.env)[MEMORY_LEASE_HOST_ENV] === "1" &&
              normalizeMemoryLeaseBaseUrl(provider.config.api.baseUrl ?? "") !== undefined),
        );
      },
      refreshProviderRegistry: async (reason) => {
        await activeProviderRegistryRuntime.runtime.registryService.refresh(reason);
      },
      version: options.version,
    }));
    if (configResult.config.features.mcp !== false) {
      nodeReplBrowserBroker = createNodeReplBrowserBroker({
        browserControlPort: server.browserControlPort,
        logger,
        platform: process.platform,
      });
      const broker = nodeReplBrowserBroker;
      await acquireProtocolStartupResource({
        signal: options.lifecycle?.signal,
        logger,
        create: () => broker.ready,
      });
    }
    const connection = new OrvletProtocolNdjsonConnection({
      signal: options.lifecycle?.signal,
      clearPostResponseMessages: () => server.clearPostResponseMessages(),
      handleMessage: (message) => server.handleMessage(message),
      input,
      logger,
      onTransportClosed: (error) => server.disconnectClient(error),
      output,
      takePostResponseBatch: (requestId) => server.takePostResponseBatch(requestId),
    });
    server.setNotificationSink((notification) => connection.send(notification));
    connection.start();
    periodicMaintenance = startProtocolPeriodicMaintenance(server, logger);
    startupTimer.complete("Orvlet Protocol agent startup completed", {
      event: "orvlet_protocol.startup.completed",
      stage: "total",
    });
    scheduleStartupLogRetentionCleanup(loggerFactory, logger);
    await connection.waitForClose();
  } catch (error) {
    options.lifecycle?.requestShutdown(
      error instanceof Error ? error : new Error("Protocol runtime failed", { cause: error }),
    );
    startupTimer.fail("Orvlet Protocol agent startup failed", error, {
      event: "orvlet_protocol.startup.failed",
      stage: "total",
    });
    throw error;
  } finally {
    options.lifecycle?.requestShutdown();
    await cleanupProtocolRuntime({
      logger,
      deadlineAt: options.lifecycle?.deadlineAt,
      server: serverForCleanup,
      periodicMaintenance,
      nodeReplBrowserBroker,
      mcpPort,
      mcpConnectionPool,
      sessionStore,
      providerRegistryRuntime,
      purgeOwnTemporarySessions: () =>
        sweepTemporarySessions(
          {
            cliStorageRoot: resolveTemporarySessionStorageRoot(options.env),
            sessionStore,
            logger,
          },
          "own",
        ),
    });
    logger.info("Orvlet Protocol agent shutdown completed", {
      ...traceContextToLogContext(traceContext),
      event: "orvlet_protocol.shutdown.completed",
      module: "bootstrap.orvlet_protocol",
      status: "completed",
    });
  }
}
