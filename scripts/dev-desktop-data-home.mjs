// Dev data-home default for the isolated desktop dev task
// (specs/conversation-import-wizard.md, "Hygiene"): an explicit
// ORVLET_DATA_BASE_DIR always wins unchanged; otherwise the data base is
// `orvlet-dev-home` under the OS temp directory — never derived from the
// caller's HOME, which a test harness may have pointed inside the checkout.
import { tmpdir } from "node:os";
import { join } from "node:path";

export const DEV_DESKTOP_DATA_HOME_NAME = "orvlet-dev-home";

/**
 * Resolves the ORVLET_DATA_BASE_DIR for an isolated dev run.
 * `env.ORVLET_DATA_BASE_DIR` (trimmed, non-empty) is returned unchanged so
 * explicit overrides keep working; anything else falls back to the temp dir.
 */
export function resolveDevDesktopDataBaseDir(env = process.env, tempRoot = tmpdir()) {
  const explicit = env.ORVLET_DATA_BASE_DIR?.trim();
  if (explicit) return env.ORVLET_DATA_BASE_DIR;
  return join(tempRoot, DEV_DESKTOP_DATA_HOME_NAME);
}
