// The Local Host's editor language-server pool (specs/lsp.md, "Editor language servers"): one
// connection per (workspace key, server), owned here; the renderer drives the LSP session.
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { homedir } from "node:os";
import { extname, relative, isAbsolute, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { Event } from "@orvlet/rpc";
import {
  builtinServerForExtension,
  formatInstallCommand,
  languageServerWorkspaceKey,
  type LanguageServerConnectRequest,
  type LanguageServerConnectResult,
  type LanguageServerStateEvent,
} from "@orvlet/shared/language-servers";
import { compileDenyReadSeatbeltRules, privateStateGuardedLaunch } from "@orvlet/shared/command-sandbox-spawn";
import { currentOfflineModeState } from "@orvlet/shared/offline-guard";
import { RestartBackoff } from "@orvlet/shared/restart-backoff";
import { createCommandSandboxSettingsAccess } from "../system/commandSandboxSettings.js";
import { EditorServerConnection, LanguageServerRelayError } from "./editorServerConnection.js";
import type { EditorServerTable } from "./languageServerConfig.js";

export const MAX_EDITOR_SERVERS = 8;

const noMessages: Event<string> = () => ({ dispose: () => undefined });
const closedState: Event<LanguageServerStateEvent> = (listener) => {
  let active = true;
  queueMicrotask(() => {
    if (active) listener({ state: "exited", message: "The language server connection closed." });
  });
  return { dispose: () => void (active = false) };
};

export interface EditorServerPoolOptions {
  table: EditorServerTable;
  env: NodeJS.ProcessEnv;
  /**
   * Folder trust (specs/tool-approvals.md, "Folder trust"): language servers load and run project
   * code (a project's own TypeScript, Cargo build settings, Package.swift, Go toolchains), so they
   * start only in a folder trusted for automation.
   */
  isFolderTrusted(target: { workspacePath: string; workspaceIdentity?: string }): Promise<boolean>;
  logger?: { info(message: string, details?: Record<string, unknown>): void; warn(message: string, details?: Record<string, unknown>): void };
  /** Test seam: overrides `~/.orvlet/cli/command-sandbox.json` for denyRead, guard opt-out and env policy. */
  commandSandboxSettingsPath?: string;
  /** Platform override for tests. */
  platform?: NodeJS.Platform;
  /** Test seam: overrides `/usr/bin/sandbox-exec` path for missing-Seatbelt verification. */
  sandboxExecPath?: string;
}

export class EditorServerPool {
  private readonly byId = new Map<string, EditorServerConnection>();
  private readonly byKey = new Map<string, EditorServerConnection>();
  private readonly backoff = new Map<string, RestartBackoff>();
  private readonly lastErrors = new Map<string, string>();
  private readonly commandSandboxAccess: ReturnType<typeof createCommandSandboxSettingsAccess>;
  private disposed = false;

  constructor(private readonly options: EditorServerPoolOptions) {
    this.commandSandboxAccess = createCommandSandboxSettingsAccess({
      env: options.env,
      ...(options.platform ? { platform: options.platform } : {}),
      ...(options.commandSandboxSettingsPath ? { settingsPath: options.commandSandboxSettingsPath } : {}),
    });
  }

  private slotKey(workspaceKey: string, serverName: string): string {
    return `${workspaceKey}\u0000${serverName}`;
  }

  private backoffFor(serverName: string): RestartBackoff {
    let entry = this.backoff.get(serverName);
    if (!entry) {
      entry = new RestartBackoff();
      this.backoff.set(serverName, entry);
    }
    return entry;
  }

  private connectChain: Promise<unknown> = Promise.resolve();

  /** Connects one at a time, so two editors never start the same server twice. */
  connect(request: LanguageServerConnectRequest): Promise<LanguageServerConnectResult> {
    const next = this.connectChain.then(() => this.connectNow(request));
    this.connectChain = next.catch(() => undefined);
    return next;
  }

  private async connectNow(request: LanguageServerConnectRequest): Promise<LanguageServerConnectResult> {
    if (this.disposed) return { status: "failed", message: "The Local Host is shutting down." };
    const workspacePath = resolve(request.workspacePath);
    // A project is never the file system root or the home folder itself.
    if (workspacePath === "/" || workspacePath === resolve(this.options.env.HOME?.trim() || homedir())) {
      return { status: "failed", message: "Language servers run only for a project folder." };
    }
    const inside = relative(workspacePath, request.filePath);
    if (!inside || inside.startsWith("..") || isAbsolute(inside)) {
      return { status: "failed", message: "The file is not inside the project." };
    }
    try {
      if (!(await stat(workspacePath)).isDirectory()) throw new Error("not a directory");
    } catch {
      return { status: "failed", message: "The project folder does not exist." };
    }
    const extension = extname(request.filePath).toLowerCase();
    const table = await this.options.table.resolve(workspacePath);
    const spec = extension ? table.merged.byExtension.get(extension) : undefined;
    if (!spec) {
      const builtin = extension ? builtinServerForExtension(extension) : undefined;
      return {
        status: "none",
        extension,
        ...(builtin && !table.disabledByUser.has(builtin.name)
          ? {
              suggestion: {
                serverName: builtin.name,
                hint: builtin.installHint,
                ...(builtin.install ? { installCommand: formatInstallCommand(builtin.install) } : {}),
              },
            }
          : {}),
      };
    }
    // Trust is looked up for the folder the server runs in, never by a different identity.
    const trusted = await this.options.isFolderTrusted({ workspacePath }).catch(() => false);
    if (!trusted) {
      return {
        status: "untrusted",
        serverName: spec.name,
        message: `Trust this folder to start language servers (${spec.name} runs code from this project).`,
      };
    }
    const languageId = spec.extensionToLanguage[extension] ?? extension.slice(1);
    const workspaceKey = languageServerWorkspaceKey(request);
    const key = this.slotKey(workspaceKey, spec.name);
    const rootUri = pathToFileURL(workspacePath).href;
    const existing = this.byKey.get(key);
    if (existing?.isOpen && existing.clientId === request.clientId) {
      return { status: "ready", connectionId: existing.id, serverName: spec.name, languageId, rootUri, reused: true };
    }
    if (existing) await this.close(existing);
    const decision = this.backoffFor(spec.name).nextStart();
    if (decision.kind === "blocked") {
      return {
        status: "blocked",
        serverName: spec.name,
        message: `${spec.name} failed to start repeatedly. Use Try again in Settings → Language servers.`,
      };
    }
    if (decision.delayMs > 0) {
      const seconds = Math.ceil(decision.delayMs / 1000);
      return { status: "failed", serverName: spec.name, message: `${spec.name} stopped moments ago; it can start again in ${seconds} s.` };
    }
    if (this.runningCount() >= MAX_EDITOR_SERVERS) {
      return {
        status: "failed",
        serverName: spec.name,
        message: "Too many language servers are running. Close some files or stop a server in Settings → Language servers.",
      };
    }
    const sandboxView = await this.commandSandboxAccess
      .get({
        workspacePath,
        ...(request.workspaceIdentity?.trim() ? { workspaceIdentity: request.workspaceIdentity.trim() } : {}),
      })
      .catch(() => undefined);
    const includePrivateState = sandboxView?.privateStateGuard !== false;
    const denyReadEntries = sandboxView && !sandboxView.error ? sandboxView.effective.policy.denyRead : undefined;
    const environmentPolicy = sandboxView && !sandboxView.error ? sandboxView.effective.policy.environment : undefined;
    const platform = this.options.platform ?? process.platform;
    const homeDir = this.options.env.HOME?.trim() || homedir();
    const denyReadRules =
      platform === "darwin"
        ? await compileDenyReadSeatbeltRules(denyReadEntries, { workspaceRoots: [workspacePath], homeDir })
        : [];
    let guardedLaunch: { file: string; args: string[] };
    try {
      guardedLaunch = await privateStateGuardedLaunch(spec.command, spec.args, {
        subject: spec.name,
        offline: currentOfflineModeState()?.isOffline() === true,
        includePrivateState,
        extraDenyRules: denyReadRules,
        platform,
        env: this.options.env,
        home: homeDir,
        ...(this.options.sandboxExecPath ? { sandboxExecPath: this.options.sandboxExecPath } : {}),
      });
    } catch (error) {
      return {
        status: "failed",
        serverName: spec.name,
        message: error instanceof Error ? error.message : String(error),
      };
    }
    const connection = new EditorServerConnection({
      connectionId: `lsp-${randomUUID()}`,
      clientId: request.clientId,
      workspaceKey,
      workspacePath,
      spec,
      executable: spec.command,
      launch: guardedLaunch,
      ...(environmentPolicy ? { environmentPolicy } : {}),
      env: this.options.env,
      onExit: (ended, unexpected) => this.onExit(ended, key, unexpected),
    });
    this.byId.set(connection.id, connection);
    this.byKey.set(key, connection);
    this.options.logger?.info("Started an editor language server", { server: spec.name });
    return { status: "ready", connectionId: connection.id, serverName: spec.name, languageId, rootUri, reused: false };
  }

  /**
   * Stops the servers of every folder that is no longer trusted (called when the folder trust file
   * changed, from any window). Their editors are told why and offer to trust the folder again.
   */
  async recheckTrust(): Promise<number> {
    const open = [...this.byId.values()].filter((connection) => connection.isOpen);
    const verdicts = new Map<string, Promise<boolean>>();
    let stopped = 0;
    await Promise.all(
      open.map(async (connection) => {
        const path = connection.workspacePath;
        if (!verdicts.has(path)) verdicts.set(path, this.options.isFolderTrusted({ workspacePath: path }).catch(() => false));
        if (await verdicts.get(path)) return;
        stopped += 1;
        connection.announceStop(`Language servers stopped: this folder is no longer trusted.`);
        for (const [key, value] of this.byKey) if (value === connection) this.byKey.delete(key);
        await connection.shutdown();
      }),
    );
    if (stopped > 0) this.options.logger?.info("Stopped editor language servers of an untrusted folder", { count: stopped });
    return stopped;
  }

  private onExit(connection: EditorServerConnection, key: string, unexpected: boolean): void {
    this.backoffFor(connection.serverName).recordExit({ startedAt: connection.startedAt, unexpected });
    if (unexpected) {
      this.lastErrors.set(connection.serverName, `${connection.serverName} stopped unexpectedly.`);
      this.options.logger?.warn("An editor language server stopped", { server: connection.serverName });
    }
    if (this.byKey.get(key) === connection) this.byKey.delete(key);
    // The id stays known until release so late sends get the "closed" error, not "unknown".
  }

  private runningCount(): number {
    let count = 0;
    for (const connection of this.byId.values()) if (connection.isOpen) count += 1;
    return count;
  }

  send(connectionId: string, message: string): void {
    const connection = this.byId.get(connectionId);
    if (!connection) throw new LanguageServerRelayError("The language server connection closed.");
    connection.send(message);
  }

  onMessage(connectionId: string): Event<string> {
    return this.byId.get(connectionId)?.onMessage ?? noMessages;
  }

  onState(connectionId: string): Event<LanguageServerStateEvent> {
    return this.byId.get(connectionId)?.onState ?? closedState;
  }

  async release(connectionId: string, clientId: string): Promise<void> {
    const connection = this.byId.get(connectionId);
    if (!connection || connection.clientId !== clientId) return;
    await this.close(connection);
  }

  private async close(connection: EditorServerConnection): Promise<void> {
    for (const [key, value] of this.byKey) if (value === connection) this.byKey.delete(key);
    await connection.shutdown();
    this.byId.delete(connection.id);
    connection.dispose();
  }

  /** Running connections per server name. */
  runningByServer(): Map<string, number> {
    const counts = new Map<string, number>();
    for (const connection of this.byId.values()) {
      if (connection.isOpen) counts.set(connection.serverName, (counts.get(connection.serverName) ?? 0) + 1);
    }
    return counts;
  }

  isBlocked(serverName: string): boolean {
    return this.backoff.get(serverName)?.blocked ?? false;
  }

  lastError(serverName: string): string | undefined {
    return this.lastErrors.get(serverName);
  }

  async stopServer(serverName: string): Promise<number> {
    const targets = [...this.byId.values()].filter((connection) => connection.serverName === serverName);
    await Promise.all(targets.map((connection) => this.close(connection)));
    return targets.length;
  }

  async restartServer(serverName: string): Promise<void> {
    this.backoff.get(serverName)?.reset();
    this.lastErrors.delete(serverName);
    await this.stopServer(serverName);
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.byId.values()].map((connection) => this.close(connection)));
  }
}
