// Reads the user's browser permissions for the agent (specs/browser-use.md, "Agent browser
// permissions"): `~/.orvlet/cli/browser-agent-permissions.json`, read on every use (no cache). A file
// that exists but cannot be read or parsed fails closed for download and upload (Block) and leaves
// Browse to the task's approvals.
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import {
  BROWSER_AGENT_PERMISSIONS_PATH_SEGMENTS,
  DEFAULT_BROWSER_AGENT_PERMISSIONS,
  parseBrowserAgentPermissionsText,
  serializeBrowserAgentPermissions,
  updateBrowserAgentSite,
  type BrowserAgentPermissions,
} from "@orvlet/shared/browser-agent-permissions";

export type LoadedBrowserAgentPermissions =
  | { permissions: BrowserAgentPermissions; error?: undefined }
  | { permissions: BrowserAgentPermissions; error: string };

export function browserAgentPermissionsPath(home: string = homedir()): string {
  return join(home, ...BROWSER_AGENT_PERMISSIONS_PATH_SEGMENTS);
}

export async function loadBrowserAgentPermissions(home: string = homedir()): Promise<LoadedBrowserAgentPermissions> {
  const path = browserAgentPermissionsPath(home);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { permissions: DEFAULT_BROWSER_AGENT_PERMISSIONS };
    return { permissions: DEFAULT_BROWSER_AGENT_PERMISSIONS, error: `The browser permissions file ${path} could not be read (${code ?? "error"}).` };
  }
  const parsed = parseBrowserAgentPermissionsText(text);
  return parsed.ok ? { permissions: parsed.permissions } : { permissions: DEFAULT_BROWSER_AGENT_PERMISSIONS, error: `${parsed.error} (${path})` };
}

/**
 * Saves "Always allow <host>" for Browse (row 1771) in the same file Settings > Browser edits, so the
 * user can revoke it there. A file that cannot be read back is left alone (returns false: the step
 * is then allowed once only).
 */
export async function saveBrowserSiteAlwaysAllow(host: string, home: string = homedir()): Promise<boolean> {
  const loaded = await loadBrowserAgentPermissions(home);
  if (loaded.error) return false;
  const next = updateBrowserAgentSite(loaded.permissions, host, "browse", "allow");
  if (next === loaded.permissions) return false;
  const path = browserAgentPermissionsPath(home);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, serializeBrowserAgentPermissions(next), { mode: 0o600 });
  await rename(temporary, path);
  return true;
}
