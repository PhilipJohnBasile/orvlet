import { resolve } from "node:path";
import { resolveAppLoggerFactory } from "./app-logging.js";
import { createConfig } from "@orvlet/adapters/config";
import {
  createRootTraceContext,
  traceContextToLogContext,
  createSessionId,
} from "@orvlet/contracts";
import { StartupTimer, startupNow } from "../startup-logging.js";
import { scheduleStartupLogRetentionCleanup } from "../log-retention.js";
import type { OrvletAppOptions } from "./types.js";
import { createConfigCliOverrides, resolveEffectiveConfigResult } from "./app-config-options.js";
import {
  completeAppStartup,
  markConfigurationLoaded,
  markRuntimeConstructed,
  startAppStartup,
} from "./startup-marks.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

export function createAppStartupState(options: OrvletAppOptions) {
  const startupStartedAt = startupNow();
  const appVersion = options.version ?? "0.0.0";
  const sessionId = options.sessionId ?? createSessionId();
  const traceContext = options.traceContext ?? createRootTraceContext({ sessionId });
  const workingDirectory = resolve(options.runtimeConfig?.workingDirectory ?? process.cwd());
  const configResult = resolveEffectiveConfigResult(
    createConfig({
      env: options.env,
      projectConfigPath: options.projectConfigPath,
      workingDirectory,
      workspaceIdentity: options.runtimeConfig?.memory?.workspaceIdentity,
      skipUserConfig: options.restricted === true || options.skipUserConfig,
      skipProjectConfig: options.restricted === true || options.skipProjectConfig === true,
      userConfigPath: options.userConfigPath,
      cliOverrides: createConfigCliOverrides(options),
    }),
    options,
  );
  const loggerFactory = resolveAppLoggerFactory(options, configResult.config.logging);
  const logger = loggerFactory.createLogger("orvlet").child({
    ...traceContextToLogContext(traceContext),
    module: "bootstrap",
  });
  const startupTimer = new StartupTimer(
    logger,
    {
      ...traceContextToLogContext(traceContext),
      module: "bootstrap",
      startupKind: "orvlet_app",
    },
    startupStartedAt,
  );
  startAppStartup({
    hasInjectedModelAdapter: options.modelAdapter !== undefined,
    resume: options.resume === true,
    startupTimer,
  });
  markConfigurationLoaded({
    configResult,
    startupTimer,
  });
  const modelLogger = loggerFactory.createLogger("orvlet").child({
    ...traceContextToLogContext(traceContext),
    module: "adapters.model",
  });
    return { appVersion, sessionId, traceContext, workingDirectory, configResult, loggerFactory, logger, startupTimer, modelLogger };
}

export function completeAppConstruction(ports: AppConstructionAccessors) {
  const options = ports.options();
  const sessionId = ports.sessionId();
  const startupTimer = ports.startupTimer();
  const workingDirectory = ports.workingDirectory();
  const loggerFactory = ports.loggerFactory();
  const logger = ports.logger();
  markRuntimeConstructed({
    hasInjectedModelAdapter: options.modelAdapter !== undefined,
    sessionId,
    startupTimer,
  });
  completeAppStartup({
    sessionId,
    startupTimer,
    workingDirectory,
  });
  scheduleStartupLogRetentionCleanup(loggerFactory, logger);
}
