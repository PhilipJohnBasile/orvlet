import { createNodeLoggerFactory } from "@orvlet/adapters/logging";
import { LogLevel, type LoggerFactory, type RuntimeConfig } from "@orvlet/contracts";
import type { OrvletAppOptions } from "./types.js";

const LOG_LEVELS = {
  debug: LogLevel.Debug,
  info: LogLevel.Info,
  warn: LogLevel.Warn,
  error: LogLevel.Error,
} satisfies Record<RuntimeConfig["logging"]["level"], LogLevel>;

/** The app may configure its own factory, never a factory borrowed from another owner. */
export function resolveAppLoggerFactory(
  options: Pick<OrvletAppOptions, "loggerFactory" | "env">,
  logging: RuntimeConfig["logging"],
): LoggerFactory {
  return (
    options.loggerFactory ??
    createNodeLoggerFactory({
      env: options.env,
      minLevel: LOG_LEVELS[logging.level],
      consoleFormat: logging.format,
    })
  );
}
