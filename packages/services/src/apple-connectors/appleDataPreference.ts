// Apple data connectors (specs/apple-connectors.md): the session runtime preference the local Host
// hands to its agent. Present only on macOS, with at least one connector on and the helper that
// Main handed to this Host present and executable.
import { constants } from "node:fs";
import { access } from "node:fs/promises";
import {
  APPLE_DATA_HELPER_PATH_ENV,
  normalizeAppleConnectorIds,
  type AppleDataRuntimePreference,
} from "@orvlet/shared";

export async function resolveAppleDataPreference(
  enabled: readonly string[] | undefined,
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): Promise<{ appleData?: AppleDataRuntimePreference }> {
  const connectors = normalizeAppleConnectorIds(enabled);
  const helperPath = (options.env ?? process.env)[APPLE_DATA_HELPER_PATH_ENV]?.trim();
  if ((options.platform ?? process.platform) !== "darwin" || connectors.length === 0 || !helperPath) return {};
  try {
    await access(helperPath, constants.X_OK);
  } catch {
    return {};
  }
  return { appleData: { connectors, helperPath } };
}
