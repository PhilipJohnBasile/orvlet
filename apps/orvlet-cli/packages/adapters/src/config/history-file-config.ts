// The `history` keys of the CLI config file for `/config` (ledger rows 910 and 1935): read them and
// patch only them, keeping every other key.
import { atomicWriteJson, readJsonConfigFileOrEmpty } from "./file-config-io.js";
import { isRecord } from "./file-config-patches.js";
import { resolvePath } from "./file-config.adapter.js";

export interface HistoryConfigValues {
  persistence?: "save-all" | "none";
  maxBytes?: number;
}

/** The `history` keys of a JSON config file; a missing or unreadable file reads as no keys. */
export async function readHistoryFromFileConfig(filePath: string): Promise<HistoryConfigValues> {
  try {
    const parsed = await readJsonConfigFileOrEmpty(resolvePath(filePath));
    const history = isRecord(parsed.history) ? parsed.history : {};
    return {
      ...(history.persistence === "save-all" || history.persistence === "none" ? { persistence: history.persistence } : {}),
      ...(typeof history.maxBytes === "number" ? { maxBytes: history.maxBytes } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Patch only the `history` keys of a JSON config file (`/config history.maxBytes`); every other key stays.
 * The caller validates the values against the config schema first.
 */
export async function updateHistoryInFileConfig(
  filePath: string,
  patch: HistoryConfigValues,
): Promise<{ path: string; history: HistoryConfigValues }> {
  const resolvedPath = resolvePath(filePath);
  const parsed = await readJsonConfigFileOrEmpty(resolvedPath);
  const history = { ...(isRecord(parsed.history) ? parsed.history : {}), ...patch };
  await atomicWriteJson(resolvedPath, { ...parsed, history });
  return { path: resolvedPath, history };
}
