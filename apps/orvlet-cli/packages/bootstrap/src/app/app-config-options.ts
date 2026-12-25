import type { ConfigResult } from "@orvlet/adapters/config";
import { detectLocale, resolveLocale } from "@orvlet/i18n";
import type { RuntimeConfigPatch, SupportedLocale, UiLocale } from "@orvlet/contracts";
import {
  RESTRICTED_MODE_FULL_ACCESS_ERROR,
  withRestrictedModeDisallowedTools,
} from "@orvlet/shared/restricted-mode";
import type { OrvletAppOptions } from "./types.js";
import { isAppSafeMode } from "./safe-mode.js";

export function isMessageEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.ORVLET_MESSAGE_ENABLED === "1" || env.ORVLET_MESSAGE_ENABLED === "true";
}

export function createConfigCliOverrides(
  options: OrvletAppOptions,
): RuntimeConfigPatch | undefined {
  const overrides: RuntimeConfigPatch = { ...options.configOverrides };
  const permission: NonNullable<RuntimeConfigPatch["permission"]> = { ...overrides.permission };

  if (options.runtimeConfig?.mode) {
    permission.mode = options.runtimeConfig.mode;
  }
  if (options.runtimeConfig?.toolAllowlist) {
    permission.allowedTools = [...options.runtimeConfig.toolAllowlist];
  }
  if (options.runtimeConfig?.toolDisallowlist) {
    // headless CLI of denylist At the same time projected permission config, Enable the execution time
    // The path and provider-visible The tool page shares the same banned list.
    permission.disallowedTools = [...options.runtimeConfig.toolDisallowlist];
  }
  if (options.restricted === true) {
    // Restricted mode (specs/headless-cli.md): the CLI layer is applied last, so no configuration
    // file can turn these back on.
    if (permission.mode === "yolo") throw new Error(RESTRICTED_MODE_FULL_ACCESS_ERROR);
    permission.allowedTools = [];
    permission.autoApproveHighRisk = false;
    permission.allowMediumRiskInAuto = false;
    permission.disallowedTools = withRestrictedModeDisallowedTools(permission.disallowedTools);
    overrides.features = { ...overrides.features, mcp: false };
    overrides.hooks = { ...overrides.hooks, enabled: false };
  }
  if (isAppSafeMode(options)) {
    // Safe mode (specs/safe-mode.md): the CLI layer is applied last, so no file turns these back on.
    // MCP servers are filtered in resolveConfiguredMcpServers so Orvlet's built-in ones keep working.
    overrides.features = { ...overrides.features, skill: false };
    overrides.hooks = { ...overrides.hooks, enabled: false };
  }
  if (Object.keys(permission).length > 0) {
    overrides.permission = permission;
  }
  if (options.uiLocale) {
    overrides.ui = {
      ...overrides.ui,
      locale: options.uiLocale,
    };
  }

  return Object.keys(overrides).length > 0 ? overrides : undefined;
}

export function resolveEffectiveConfigResult(
  configResult: ConfigResult,
  options: OrvletAppOptions,
): ConfigResult {
  const requestedLocale = configResult.config.ui.locale;
  const effectiveLocale = resolveEffectiveLocale(requestedLocale, options);

  if (effectiveLocale === requestedLocale) {
    return configResult;
  }

  return {
    ...configResult,
    config: {
      ...configResult.config,
      ui: {
        ...configResult.config.ui,
        locale: effectiveLocale,
      },
    },
  };
}

export function resolveEffectiveLocale(
  requestedLocale: UiLocale,
  options: OrvletAppOptions,
): SupportedLocale {
  const detectedLocale = requestedLocale === "auto" ? detectAppLocale(options) : undefined;
  return resolveLocale(requestedLocale, detectedLocale);
}

function detectAppLocale(options: OrvletAppOptions): SupportedLocale | undefined {
  if (options.uiDetectedLocale !== undefined) {
    return detectLocale({
      intlLocale: options.uiDetectedLocale,
    });
  }

  return detectLocale({
    env: options.env ?? process.env,
    intlLocale: resolveIntlLocale(),
  });
}

function resolveIntlLocale(): string | undefined {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    return undefined;
  }
}
