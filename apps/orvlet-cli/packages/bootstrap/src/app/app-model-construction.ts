import { createWorkspaceLookasideSupplier } from "./workspace-lookaside.js";
import { resolveOrvletRuntimeEnv } from "@orvlet/shared";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { createModelAdapter } from "../model-factory.js";
import { getModelIoDir } from "./paths.js";
import { createModelCatalogPort } from "./model-catalog-port.js";
import { createRuntimeAiSdkModelExecutionConfig } from "../model-config.js";
import { ApiProviderModelRuntime } from "./provider-registry-model-runtime.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

export function createAppModelAdapter(ports: AppConstructionAccessors) {
  const options = ports.options();
  const appVersion = ports.appVersion();
  const configResult = ports.configResult();
  const modelLogger = ports.modelLogger();
  const modelIoDir = ports.modelIoDir();
  const modelExecutionConfig = createRuntimeAiSdkModelExecutionConfig(options.env, {
    appVersion,
    network: configResult.config.network,
    sourceTitle: options.sourceTitle,
  });
  modelExecutionConfig.workspaceLookaside = createWorkspaceLookasideSupplier({
    env: options.env ?? process.env, workspacePath: ports.runtimeConfig().workspacePath ?? ports.workingDirectory(),
    workspaceIdentity: ports.runtimeConfig().workspaceIdentity?.toString(),
    remote: !!ports.runtimeConfig().remoteSessionId || String(ports.runtimeConfig().workspaceIdentity ?? "").startsWith("remote:"),
  });
  const modelAdapter =
    options.modelAdapter ??
    createModelAdapter({
      env: options.env,
      logger: modelLogger,
      modelIoDir,
      modelIoFullRetentionEnabled: options.modelIoFullRetentionEnabled,
      executionConfig: modelExecutionConfig,
      streamIdleTimeoutMs: configResult.config.modelStream.idleTimeoutMs,
    });
  return modelAdapter;
}

export function createAppModelCatalogPort(ports: AppConstructionAccessors) {
  const options = ports.options();
  const getRuntime = ports.getRuntime();
  const modelCatalogPort = createModelCatalogPort({
    registry: options.providerRegistry,
    currentSelection: () => getRuntime().getSessionModelSelection(),
    // The process's own offline guard (installed first in agent processes; absent elsewhere).
    isOffline: () => currentOfflineModeState()?.isOffline() === true,
  });
  return modelCatalogPort;
}

export function createAppProviderModelRuntime(ports: AppConstructionAccessors) {
  const options = ports.options();
  const modelAdapter = ports.modelAdapter();
  return new ApiProviderModelRuntime({
    registry: options.providerRegistry,
    modelAdapter,
    ...(options.mainAgentProfile?.providerIsolation === "profile"
      ? { profileHomeKey: options.mainAgentProfile.profileHomeKey } : {}),
  });
}

export function resolveAppModelIoDirectory(ports: AppConstructionAccessors) {
  const cliStorageRoot = ports.cliStorageRoot();
  const options = ports.options();
  const modelIoDir = getModelIoDir(
    cliStorageRoot,
    resolveOrvletRuntimeEnv(options.env ?? process.env) === "development",
  );
  return modelIoDir;
}
