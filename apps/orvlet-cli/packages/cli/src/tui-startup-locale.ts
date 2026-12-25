import { createConfig } from "@orvlet/adapters/config";
import type { RuntimeConfigPatch } from "@orvlet/contracts";
import { resolveLocale, type SupportedLocale } from "@orvlet/i18n";
import type { GlobalOptions } from "@orvlet/shared-types";
import type { RunDependencies } from "./cli-types.js";
import { readCliConfigOverrides } from "./config-overrides.js";

type ResolveTuiStartupLocaleInput = {
  deps: RunDependencies;
  options: GlobalOptions;
  workingDirectory: string;
};

const localeCliOverrides = (locale: GlobalOptions["locale"]): RuntimeConfigPatch | undefined =>
  locale
    ? {
        ui: {
          locale,
        },
      }
    : undefined;

export function resolveTuiStartupLocale({
  deps,
  options,
  workingDirectory,
}: ResolveTuiStartupLocaleInput): SupportedLocale {
  const overrides = readCliConfigOverrides(options.configOverrides);
  const localeOverride = localeCliOverrides(options.locale);
  const configResult = createConfig({
    cliOverrides: localeOverride
      ? { ...overrides, ui: { ...overrides?.ui, ...localeOverride.ui } }
      : overrides,
    env: deps.env ?? process.env,
    projectConfigPath: deps.projectConfigPath,
    skipUserConfig: deps.skipUserConfig,
    userConfigPath: deps.userConfigPath,
    workingDirectory,
  });

  // login-required startup renders local TUI panels before OrvletApp
  // exists, so the CLI boundary must resolve persisted ui.locale itself.
  return resolveLocale(configResult.config.ui.locale, options.detectedLocale);
}
