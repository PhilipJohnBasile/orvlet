// `orvlet.database` (specs/extensions.md; specs/plugin-surfaces.md, "Plugin database"): a plugin
// extension's statements on its plugin's own SQLite database, the file the plugin's surfaces use
// through the Host. Like the Host, the agent runs each statement in one helper process (same rules,
// limits and 5-second stop), so a statement never blocks the agent; an agent built as a single
// executable cannot start the helper and runs it in this process. User and project extensions have
// no plugin database.
import {
  canRunPluginDatabaseHelper,
  createPluginDatabaseHelper,
  pluginDatabasePath,
  pluginStorageRootFromEnv,
  runPluginDatabaseInProcess,
  type PluginDatabaseHelper,
} from "@orvlet/shared/node/plugin-database";
import { PLUGIN_DATABASE_NOT_A_PLUGIN, type PluginDatabaseResult } from "@orvlet/shared/plugin-surfaces";
import type { ExtensionCandidate } from "./discovery.js";

export const EXTENSION_UNLOADED = "The extension was unloaded.";

export interface ExtensionDatabaseApi {
  exec(sql: unknown, params?: unknown): Promise<PluginDatabaseResult>;
  query(sql: unknown, params?: unknown): Promise<PluginDatabaseResult>;
}

/** One helper for the agent process, started on the first statement; it exits when idle. */
let agentHelper: PluginDatabaseHelper | undefined;

function runStatement(file: string, request: unknown): Promise<PluginDatabaseResult> {
  if (!canRunPluginDatabaseHelper()) return runPluginDatabaseInProcess(file, request);
  agentHelper ??= createPluginDatabaseHelper();
  return agentHelper.run(file, request);
}

export function createExtensionDatabaseApi(input: {
  candidate: ExtensionCandidate;
  env: NodeJS.ProcessEnv | undefined;
  isDisposed: () => boolean;
  /** The extension realm's `Promise`: an unhandled rejection is then attributed to the extension. */
  contextPromise: PromiseConstructor;
}): Readonly<ExtensionDatabaseApi> {
  const run = async (op: "exec" | "query", sql: unknown, params: unknown): Promise<PluginDatabaseResult> => {
    const pluginId = input.candidate.source === "plugin" ? input.candidate.pluginId : undefined;
    if (!pluginId) throw new Error(PLUGIN_DATABASE_NOT_A_PLUGIN);
    if (input.isDisposed()) throw new Error(EXTENSION_UNLOADED);
    const file = pluginDatabasePath(pluginStorageRootFromEnv(input.env ?? process.env), pluginId);
    return runStatement(file, { op, sql, ...(params === undefined ? {} : { params }) });
  };
  const inRealm = (promise: Promise<PluginDatabaseResult>) =>
    new input.contextPromise<PluginDatabaseResult>((resolve, reject) => {
      promise.then(resolve, reject);
    });
  return Object.freeze({
    exec: (sql: unknown, params?: unknown) => inRealm(run("exec", sql, params)),
    query: (sql: unknown, params?: unknown) => inRealm(run("query", sql, params)),
  });
}
