// The private-state guard settings (specs/command-sandbox.md, "Private-state guard in Full access"):
// the global override and the per-project opt-outs in the user-level command sandbox settings.
import type { CommandSandboxSettings } from "./command-sandbox.js";

/**
 * Whether the private-state guard applies (specs/command-sandbox.md): on unless the global override
 * is `off` or the user opted this project out. An unusable settings file keeps it on.
 */
export function resolvePrivateStateGuard(
  settings: CommandSandboxSettings | undefined,
  candidateKeys: readonly (string | undefined)[],
): boolean {
  if (!settings) return true;
  if (settings.privateStateGuard === "off") return false;
  const optOuts = settings.privateStateGuardOptOuts;
  return !candidateKeys.some((key) => key !== undefined && optOuts?.[key] === true);
}

/** The settings with the project's opt-out set or cleared (nothing else changes). */
export function withPrivateStateGuardOptOut(settings: CommandSandboxSettings, projectKey: string, optOut: boolean): CommandSandboxSettings {
  const optOuts = { ...settings.privateStateGuardOptOuts };
  if (optOut) optOuts[projectKey] = true;
  else delete optOuts[projectKey];
  const { privateStateGuardOptOuts: _previous, ...rest } = settings;
  return Object.keys(optOuts).length > 0 ? { ...rest, privateStateGuardOptOuts: optOuts } : rest;
}
