// Which debug adapters this session can use: built-in detection (cached for the process) plus the
// user's `dap.json` (specs/debugging.md "Configuration file").

import type { Logger } from "@orvlet/contracts";
import { ExecutableLocator } from "../lsp/builtin-servers.js";
import { detectBuiltinAdapters, mergeDapLayers, type DapAdapterSpec, type DapDetectionOptions } from "./adapters.js";
import { readDapConfigFile } from "./config.js";

export interface DetectDebugAdaptersOptions extends DapDetectionOptions {
  /** `<storage root>/dap.json`. */
  userConfigPath: string;
  logger?: Logger;
}

let builtinCache: { key: string; adapters: Promise<DapAdapterSpec[]> } | undefined;
const loggedWarnings = new Set<string>();

export async function detectDebugAdapters(options: DetectDebugAdaptersOptions): Promise<DapAdapterSpec[]> {
  const key = options.env.PATH ?? "";
  const cacheable = options.probeDebugpy === undefined && options.searchDirectories === undefined;
  let builtins: Promise<DapAdapterSpec[]>;
  if (cacheable && builtinCache?.key === key) {
    builtins = builtinCache.adapters;
  } else {
    builtins = detectBuiltinAdapters(options);
    if (cacheable) builtinCache = { key, adapters: builtins };
  }
  const user = await readDapConfigFile(options.userConfigPath, "user");
  const merged = await mergeDapLayers(
    await builtins,
    user.layer ? [user.layer] : [],
    new ExecutableLocator(options.env, options.searchDirectories),
  );
  for (const warning of [...user.warnings, ...merged.warnings]) {
    if (loggedWarnings.has(warning)) continue;
    loggedWarnings.add(warning);
    options.logger?.warn("Debug adapter configuration warning", { event: "dap.config.warning", module: "adapters.dap", warning });
  }
  return merged.adapters;
}
