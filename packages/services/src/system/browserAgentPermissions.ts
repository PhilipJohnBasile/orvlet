// Host side of the agent's browser permissions (specs/browser-use.md, "Agent browser permissions";
// row 1806): reads and writes the user-level file the agent re-reads for every browser command.
// Asynchronous I/O only; a file that cannot be read back is never overwritten silently.
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  BROWSER_AGENT_PERMISSIONS_PATH_SEGMENTS,
  DEFAULT_BROWSER_AGENT_PERMISSIONS,
  browserAgentPermissionsSchema,
  parseBrowserAgentPermissionsText,
  serializeBrowserAgentPermissions,
  type BrowserAgentPermissions,
  type BrowserAgentPermissionsView,
} from "@orvlet/shared/browser-agent-permissions";
import { atomicWriteText } from "../fs/atomicFileUtils.js";

export interface BrowserAgentPermissionsOptions {
  env?: NodeJS.ProcessEnv;
  /** Test seam: absolute settings file path. */
  settingsPath?: string;
}

export function createBrowserAgentPermissionsAccess(options: BrowserAgentPermissionsOptions = {}) {
  const home = (options.env ?? process.env).HOME?.trim() || homedir();
  const filePath = options.settingsPath ?? join(home, ...BROWSER_AGENT_PERMISSIONS_PATH_SEGMENTS);
  let writeQueue: Promise<unknown> = Promise.resolve();

  async function read(): Promise<{ permissions: BrowserAgentPermissions; error?: string }> {
    let text: string;
    try {
      text = await readFile(filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { permissions: DEFAULT_BROWSER_AGENT_PERMISSIONS };
      return {
        permissions: DEFAULT_BROWSER_AGENT_PERMISSIONS,
        error: `The browser permissions file could not be read: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const parsed = parseBrowserAgentPermissionsText(text);
    return parsed.ok ? { permissions: parsed.permissions } : { permissions: DEFAULT_BROWSER_AGENT_PERMISSIONS, error: parsed.error };
  }

  async function view(): Promise<BrowserAgentPermissionsView> {
    const loaded = await read();
    return { filePath, permissions: loaded.permissions, ...(loaded.error ? { error: loaded.error } : {}) };
  }

  return {
    get: view,
    async set(update: unknown): Promise<BrowserAgentPermissionsView> {
      const next = browserAgentPermissionsSchema.parse(update);
      const run = async (): Promise<BrowserAgentPermissionsView> => {
        const loaded = await read();
        if (loaded.error) throw new Error(`${loaded.error} Fix or remove ${filePath}, then try again.`);
        await atomicWriteText(filePath, serializeBrowserAgentPermissions(next));
        return view();
      };
      const result = writeQueue.then(run, run);
      writeQueue = result.catch(() => undefined);
      return result;
    },
  };
}
