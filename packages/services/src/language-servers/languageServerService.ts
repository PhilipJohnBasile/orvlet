// The Local Host's ILanguageServerService: validates every call at runtime, then delegates to the
// pool (connections) or the manager (settings). specs/lsp.md, "Editor language servers".
import { join } from "node:path";
import {
  languageServerConnectRequestSchema,
  languageServerInstallRequestSchema,
  languageServerListRequestSchema,
  languageServerNameRequestSchema,
  languageServerReleaseRequestSchema,
  languageServerSendRequestSchema,
  languageServerSetEnabledRequestSchema,
  parseLanguageServerRequest,
} from "@orvlet/shared/language-servers";
import { z } from "zod";
import { folderTrustFilePath, isLanguageServerFolderTrusted, watchFolderTrustFile } from "@orvlet/shared/language-servers-node";
import { EditorServerPool } from "./editorServerPool.js";
import { EditorServerTable } from "./languageServerConfig.js";
import { LanguageServerManager } from "./languageServerManager.js";
import type { ILanguageServerService } from "./languageServers.js";

const connectionIdSchema = z.string().min(1).max(128);

export interface LanguageServerServiceOptions {
  /** `{storage root}`; the user file is `{storage root}/lsp.json`. */
  storageRoot: () => string;
  env?: NodeJS.ProcessEnv;
  searchDirectories?: readonly string[];
  /**
   * Folder trust for language servers; the default reads `~/.orvlet/cli/folder-trust.json` and
   * needs an explicit "trusted" decision (specs/lsp.md, "Folder trust").
   */
  isFolderTrusted?: (target: { workspacePath: string }) => Promise<boolean>;
  /** Watches the folder trust file and stops servers of folders no longer trusted (default on). */
  watchFolderTrust?: boolean;
  logger?: { info(message: string, details?: Record<string, unknown>): void; warn(message: string, details?: Record<string, unknown>): void };
  /** Test seam: overrides `~/.orvlet/cli/command-sandbox.json` for denyRead, guard opt-out and env policy. */
  commandSandboxSettingsPath?: string;
  /** Platform override for tests. */
  platform?: NodeJS.Platform;
  /** Test seam: overrides `/usr/bin/sandbox-exec` path for missing-Seatbelt verification. */
  sandboxExecPath?: string;
}

export interface LanguageServerServiceImpl extends ILanguageServerService {
  /** Host shutdown: stops every editor server (the watchdog covers a Host that dies first). */
  disposeAll(): void;
  disposeAllAndWait(): Promise<void>;
  /** Stops servers of folders that are no longer trusted; returns how many stopped. */
  recheckTrust(): Promise<number>;
}

export function createLanguageServerService(options: LanguageServerServiceOptions): LanguageServerServiceImpl {
  const env = options.env ?? process.env;
  const userConfigPath = () => join(options.storageRoot(), "lsp.json");
  const table = new EditorServerTable(userConfigPath, env, options.searchDirectories);
  const trustFilePath = folderTrustFilePath(env);
  const folderTrust =
    options.isFolderTrusted ?? ((target: { workspacePath: string }) => isLanguageServerFolderTrusted({ trustFilePath, workspacePath: target.workspacePath }));
  const pool = new EditorServerPool({
    table,
    env,
    isFolderTrusted: folderTrust,
    ...(options.logger ? { logger: options.logger } : {}),
    ...(options.commandSandboxSettingsPath ? { commandSandboxSettingsPath: options.commandSandboxSettingsPath } : {}),
    ...(options.platform ? { platform: options.platform } : {}),
    ...(options.sandboxExecPath ? { sandboxExecPath: options.sandboxExecPath } : {}),
  });
  // Every window's Host watches the same file, so revoking trust anywhere stops the servers here.
  const stopWatching = options.watchFolderTrust === false ? () => undefined : watchFolderTrustFile(trustFilePath, () => void pool.recheckTrust());
  const manager = new LanguageServerManager(table, pool, userConfigPath, env);
  return {
    async connect(request) {
      return pool.connect(parseLanguageServerRequest(languageServerConnectRequestSchema, request, "language server request"));
    },
    async send(request) {
      const parsed = parseLanguageServerRequest(languageServerSendRequestSchema, request, "language server message");
      pool.send(parsed.connectionId, parsed.message);
    },
    async release(request) {
      const parsed = parseLanguageServerRequest(languageServerReleaseRequestSchema, request, "language server release");
      await pool.release(parsed.connectionId, parsed.clientId);
    },
    // An invalid id gets the closed-connection events rather than an exception, which would take
    // down the RPC listener (the terminal service does the same).
    onDynamicMessage(connectionId) {
      return pool.onMessage(connectionIdSchema.safeParse(connectionId).success ? connectionId : "");
    },
    onDynamicState(connectionId) {
      return pool.onState(connectionIdSchema.safeParse(connectionId).success ? connectionId : "");
    },
    async listServers(request) {
      const parsed = parseLanguageServerRequest(languageServerListRequestSchema, request ?? {}, "language server listing");
      return manager.list(parsed.workspacePath);
    },
    async installServer(request) {
      const parsed = parseLanguageServerRequest(languageServerInstallRequestSchema, request, "install request");
      options.logger?.info("Running a language server install command", { server: parsed.name, action: parsed.action });
      return manager.install(parsed.name, parsed.action);
    },
    async checkVersion(request) {
      return manager.checkVersion(parseLanguageServerRequest(languageServerNameRequestSchema, request, "version request").name);
    },
    async setServerEnabled(request) {
      const parsed = parseLanguageServerRequest(languageServerSetEnabledRequestSchema, request, "language server setting");
      await manager.setEnabled(parsed.name, parsed.enabled);
    },
    async restartServer(request) {
      await pool.restartServer(parseLanguageServerRequest(languageServerNameRequestSchema, request, "restart request").name);
    },
    async stopServer(request) {
      const stopped = await pool.stopServer(parseLanguageServerRequest(languageServerNameRequestSchema, request, "stop request").name);
      return { stopped };
    },
    disposeAll() {
      stopWatching();
      void pool.dispose();
    },
    disposeAllAndWait: async () => {
      stopWatching();
      await pool.dispose();
    },
    recheckTrust: () => pool.recheckTrust(),
  };
}
