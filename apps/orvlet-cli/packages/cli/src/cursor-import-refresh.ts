import { resolve } from "node:path";
import { homedir } from "node:os";
import type { Logger } from "@orvlet/contracts";
import type { BootstrapModule } from "./cli-types.js";
import type { CliEnv } from "./env.js";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import { readCursorConversation } from "./cursor-chat-database.v153-row-1395.js";

export async function refreshCursorImportBeforeResume(
  sessionId: string, directory: string, env: CliEnv, logger?: Logger,
  bootstrap: () => Promise<Pick<BootstrapModule, "refreshOrvletCursorImport">> = loadBootstrapModule,
): Promise<void> {
  try {
    const api = await bootstrap();
    await api.refreshOrvletCursorImport({ env, sessionId, directory, owner: resolve(env.HOME?.trim() || homedir()),
      readSource: (composerId) => readCursorImportBundle(composerId, env.HOME?.trim() || undefined) });
  } catch {
    logger?.warn("Cursor import refresh was unavailable or needs review. The saved task was preserved.");
  }
}

/** The recorded Cursor conversation through the bounded read-only reader; refuses partial reads. */
export async function readCursorImportBundle(composerId: string, homeDirectory: string | undefined): Promise<unknown> {
  const read = await readCursorConversation(composerId, { homeDirectory });
  if (!read.ok || read.warnings.length) throw new Error("The selected Cursor source is incomplete or unavailable.");
  return read.bundle;
}
