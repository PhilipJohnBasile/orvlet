// Routes the `_orvlet/...` client-protocol requests of one connection to their modules
// (specs/client-protocol-extensions.md). It owns no state of its own beyond the modules' live
// watches and processes; sessions, approvals and the store belong to the agent that created it.
import { AcpError, AcpErrorCode } from "../protocol.js";
import type { AcpSession } from "../session.js";
import { experimentalOptInRequiredError, isExperimentalMethod, unsupportedMethodError, type NegotiatedCapabilities } from "./capabilities.js";
import { ClientCommands, type CommandSandboxPort } from "./command-sessions.js";
import { ClientConfigApi } from "./config-api.js";
import { ClientFilesystem, type FsSandboxPolicy } from "./filesystem.js";
import { type PermissionRulesPort } from "./permission-rules.js";
import { PluginReloader, type PluginAppView } from "./plugin-reload.js";
import { SessionResources, type ResourceStore } from "./resources.js";
import { TurnPager, type TurnPageStore } from "./turn-pages.js";

export interface ClientProtocolServices {
  env: NodeJS.ProcessEnv;
  store?: ResourceStore & TurnPageStore;
  sandbox?: CommandSandboxPort;
  /** The workspace's sandbox rules for file access (`_orvlet/fs/*`). */
  fsSandboxPolicy?: (workspaceRoot: string) => Promise<FsSandboxPolicy>;
  /** The project's permission rules, for file and command requests. */
  permissionRules?: PermissionRulesPort;
}

export interface ClientProtocolHost {
  /** Sends a notification to this connection (opt-outs already applied). */
  notify(method: string, params: unknown): void;
  requireSession(sessionId: string): AcpSession;
  openSessions(): Iterable<AcpSession>;
  /** Asks the connection's client to approve a command through the session's permission broker. */
  requestCommandApproval(session: AcpSession, input: { argv: readonly string[]; cwd: string }): Promise<{ approved: boolean; finish(success: boolean): void }>;
  reopenSession(sessionId: string, extraPluginDirs: readonly string[]): Promise<PluginAppView>;
}

function unavailable(what: string): AcpError {
  return new AcpError(AcpErrorCode.InternalError, `${what} is not available in this server.`);
}

export class ClientProtocol {
  private readonly filesystem: ClientFilesystem;
  private readonly commands: ClientCommands | undefined;
  private readonly resources: SessionResources | undefined;
  private readonly pages: TurnPager | undefined;
  private readonly config: ClientConfigApi;
  private readonly plugins: PluginReloader;

  constructor(
    private readonly host: ClientProtocolHost,
    services: ClientProtocolServices,
  ) {
    this.filesystem = new ClientFilesystem({
      requireSession: (sessionId) => {
        const session = host.requireSession(sessionId);
        return { cwd: session.cwd, modeId: () => session.currentModeId() };
      },
      notify: (method, params) => host.notify(method, params),
      ...(services.fsSandboxPolicy ? { sandboxPolicy: services.fsSandboxPolicy } : {}),
      ...(services.permissionRules ? { permissionRules: services.permissionRules } : {}),
    });
    this.commands = services.sandbox
      ? new ClientCommands({
          sandbox: services.sandbox,
          ...(services.permissionRules ? { permissionRules: services.permissionRules } : {}),
          notify: (method, params) => host.notify(method, params),
          requireSession: (sessionId) => {
            const session = host.requireSession(sessionId);
            return {
              cwd: session.cwd,
              modeId: () => session.currentModeId(),
              requestApproval: (input) => host.requestCommandApproval(session, input),
            };
          },
        })
      : undefined;
    this.resources = services.store
      ? new SessionResources({ store: services.store, notify: (method, params) => host.notify(method, params) })
      : undefined;
    this.pages = services.store ? new TurnPager(services.store) : undefined;
    this.config = new ClientConfigApi({
      env: services.env,
      notify: (method, params) => host.notify(method, params),
      openSessions: () => host.openSessions(),
    });
    this.plugins = new PluginReloader({
      assertSession: (sessionId) => void host.requireSession(sessionId),
      isPrompting: (sessionId) => host.requireSession(sessionId).isPrompting,
      cacheWarm: (sessionId) => host.requireSession(sessionId).cacheWarm(),
      reopen: (sessionId, dirs) => host.reopenSession(sessionId, dirs),
    });
  }

  /** True for the requests this router serves. */
  handles(method: string): boolean {
    return method.startsWith("_orvlet/fs/") || method.startsWith("_orvlet/command/") || method.startsWith("_orvlet/config/") ||
      method.startsWith("_orvlet/plugins/") || method.startsWith("_orvlet/session/resources/") || method === "_orvlet/session/page_turns";
  }

  async handle(method: string, params: unknown, capabilities: NegotiatedCapabilities): Promise<unknown> {
    if (isExperimentalMethod(method) && !capabilities.experimentalApi) throw experimentalOptInRequiredError(method);
    switch (method) {
      case "_orvlet/fs/read_file":
        return this.filesystem.readFile(params);
      case "_orvlet/fs/write_file":
        return this.filesystem.writeFile(params);
      case "_orvlet/fs/create_directory":
        return this.filesystem.createDirectory(params);
      case "_orvlet/fs/read_directory":
        return this.filesystem.readDirectory(params);
      case "_orvlet/fs/get_metadata":
        return this.filesystem.getMetadata(params);
      case "_orvlet/fs/copy":
        return this.filesystem.copy(params);
      case "_orvlet/fs/remove":
        return this.filesystem.remove(params);
      case "_orvlet/fs/watch":
        return this.filesystem.watch(params);
      case "_orvlet/fs/unwatch":
        return this.filesystem.unwatch(params);
      case "_orvlet/command/exec":
        return (this.commands ?? (() => { throw unavailable("Command sessions"); })()).exec(params);
      case "_orvlet/command/write":
        return (this.commands ?? (() => { throw unavailable("Command sessions"); })()).write(params);
      case "_orvlet/command/resize":
        return (this.commands ?? (() => { throw unavailable("Command sessions"); })()).resize(params);
      case "_orvlet/command/terminate":
        return (this.commands ?? (() => { throw unavailable("Command sessions"); })()).terminate(params);
      case "_orvlet/session/resources/add":
        return (this.resources ?? (() => { throw unavailable("Resource attachments"); })()).add(params);
      case "_orvlet/session/resources/remove":
        return (this.resources ?? (() => { throw unavailable("Resource attachments"); })()).remove(params);
      case "_orvlet/session/resources/list":
        return (this.resources ?? (() => { throw unavailable("Resource attachments"); })()).list(params);
      case "_orvlet/session/resources/find":
        return (this.resources ?? (() => { throw unavailable("Resource attachments"); })()).find(params);
      case "_orvlet/session/page_turns":
        return (this.pages ?? (() => { throw unavailable("Turn paging"); })()).page(params);
      case "_orvlet/config/read":
        return this.config.read(params);
      case "_orvlet/config/write":
        return this.config.write(params);
      case "_orvlet/plugins/reload":
        return this.plugins.reload(params);
      case "_orvlet/plugins/reload_confirm":
        return this.plugins.confirm(params);
      default:
        throw unsupportedMethodError(method);
    }
  }

  closeSession(sessionId: string): void {
    this.filesystem.closeSession(sessionId);
    this.commands?.closeSession(sessionId);
    this.plugins.closeSession(sessionId);
  }

  dispose(): void {
    this.filesystem.dispose();
    this.commands?.dispose();
    this.resources?.dispose();
  }
}
