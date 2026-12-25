import { randomUUID } from "node:crypto";
import {
  USER_CHROME_BROWSER_ID_PREFIX,
  type BrowserBackendDescriptor,
  type BrowserCommand,
  type BrowserCommandResult,
} from "@orvlet/shared";
import {
  connectCdp,
  discoverBrowserWebSocketUrl,
  validateDebuggingPort,
  type CdpConnection,
  type CdpEvent,
} from "./cdpConnection.js";
import { UserChromeTab } from "./userChromeTab.js";
import type { UserChromeSiteGrants } from "./userChromeSiteGrants.js";
import { userChromeParkAfterRedirect, userChromeSiteGate } from "./userChromeSiteGate.js";
import { executeUserChromeTabCommand } from "./userChromeTabCommands.js";
import type { BrowserAccountActionContext } from "../browserView/browserAccountActionGate.js";
import {
  buildUserChromeDescriptor,
  delay,
  record,
  unsupported,
  UNSUPPORTED_USER_CHROME_COMMANDS,
  type PartialResult,
} from "./userChromeSupport.js";

/**
 * Browser backend for the user's Chrome (specs/browser-use.md, "Your Chrome"). Main owns the
 * single CDP connection. Each task scope sees only the tabs it created; the user's own tabs are
 * never listed, read or closed.
 */

export interface UserChromeExecuteInput {
  browserId: string;
  browserGeneration?: number;
  taskScope?: { tabIds: string[]; activeTabId?: string };
  /** The task the command acts for; an account-step approval only runs for the same task. */
  sessionId?: string;
  command: BrowserCommand;
  /** A held account step the user allowed (specs/browser-account-actions-v153-row-1374.md). */
  accountActionApproval?: { challengeId: string };
  signal?: AbortSignal;
}

interface Scope {
  tabs: Map<string, UserChromeTab>;
  activeTabId?: string;
}

export interface UserChromeConnectionState {
  state: "disconnected" | "connecting" | "connected";
  transport?: "cdp" | "extension";
  port?: number;
  launchedByOrvlet?: boolean;
  browser?: string;
  error?: string;
  extensionVersion?: string;
}

export class UserChromeBackend {
  private connection: CdpConnection | null = null;
  private browserId = "";
  private generation = 0;
  private backendType: "cdp" | "extension" = "cdp";
  private state: UserChromeConnectionState = { state: "disconnected" };
  private readonly tabsBySession = new Map<string, UserChromeTab>();
  private readonly tabsById = new Map<string, UserChromeTab>();
  private readonly listeners = new Set<(state: UserChromeConnectionState) => void>();
  private connectFlight: Promise<UserChromeConnectionState> | null = null;

  constructor(
    private readonly deps: {
      connect?: (url: string) => Promise<CdpConnection>;
      discover?: typeof discoverBrowserWebSocketUrl;
      logger?: { info: (...args: unknown[]) => void; warn: (...args: unknown[]) => void };
      /** Per-site grants; Main always supplies them. Without them no site is gated (unit tests only). */
      grants?: UserChromeSiteGrants;
    } = {},
  ) {}

  getState(): UserChromeConnectionState {
    return { ...this.state };
  }

  onStateChange(listener: (state: UserChromeConnectionState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private setState(next: UserChromeConnectionState): void {
    this.state = next;
    for (const listener of this.listeners) listener(this.getState());
  }

  /** Connects to a Chrome listening on `127.0.0.1:<port>`; replaces an existing connection. */
  connect(
    port: number,
    options: { launchedByOrvlet?: boolean } = {},
  ): Promise<UserChromeConnectionState> {
    validateDebuggingPort(port);
    if (this.connectFlight) return this.connectFlight;
    const flight = (async () => {
      this.disconnect();
      this.setState({
        state: "connecting",
        port,
        launchedByOrvlet: options.launchedByOrvlet === true,
      });
      try {
        const discovered = await (this.deps.discover ?? discoverBrowserWebSocketUrl)(port);
        const connection = await (this.deps.connect ?? connectCdp)(discovered.webSocketDebuggerUrl);
        await connection.send("Target.setDiscoverTargets", { discover: true });
        this.adoptConnection(connection, "cdp", {
          port,
          launchedByOrvlet: options.launchedByOrvlet === true,
          browser: discovered.browser,
        });
        this.setState({
          state: "connected",
          transport: "cdp",
          port,
          launchedByOrvlet: options.launchedByOrvlet === true,
          browser: discovered.browser,
        });
        this.deps.logger?.info("[user-chrome] connected", { port });
      } catch (error) {
        this.setState({
          state: "disconnected",
          port,
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return this.getState();
    })().finally(() => {
      this.connectFlight = null;
    });
    this.connectFlight = flight;
    return flight;
  }

  /** Connects to the paired MV3 extension transport. Main retains no task tab membership. */
  connectExtension(connection: CdpConnection, extensionVersion: string): UserChromeConnectionState {
    this.disconnect();
    this.adoptConnection(connection, "extension", { extensionVersion });
    this.setState({ state: "connected", transport: "extension", browser: "Chrome (Orvlet extension)", extensionVersion });
    return this.getState();
  }

  private adoptConnection(
    connection: CdpConnection,
    transport: "cdp" | "extension",
    _details: { port?: number; launchedByOrvlet?: boolean; browser?: string; extensionVersion?: string },
  ): void {
    this.connection = connection;
    this.backendType = transport;
    this.generation += 1;
    this.browserId = `${USER_CHROME_BROWSER_ID_PREFIX}${randomUUID()}`;
    connection.onEvent((event) => this.handleEvent(event));
    connection.onClose(() => {
      if (this.connection !== connection) return;
      this.dropConnection("Chrome closed the connection.");
    });
  }

  /** Closes the CDP connection; Chrome and every tab keep running. */
  disconnect(reason?: string): UserChromeConnectionState {
    const connection = this.connection;
    if (!connection) {
      if (this.state.state === "connected") {
        this.setState({
          state: "disconnected",
          transport: this.state.transport,
          ...(reason ? { error: reason } : {}),
        });
      }
      return this.getState();
    }
    this.connection = null;
    this.forgetTabs(new Error("You disconnected your Chrome."));
    try {
      connection.close();
    } catch {
      // Already closed.
    }
    this.setState({
      state: "disconnected",
      transport: this.state.transport,
      port: this.state.port,
      ...(reason ? { error: reason } : {}),
    });
    this.deps.logger?.info("[user-chrome] disconnected");
    return this.getState();
  }

  private dropConnection(reason: string): void {
    this.connection = null;
    this.forgetTabs(new Error(reason));
    this.setState({ state: "disconnected", transport: this.state.transport, port: this.state.port, error: reason });
  }

  private forgetTabs(error: Error): void {
    for (const tab of this.tabsBySession.values()) {
      tab.closed = true;
      tab.failPending(error);
    }
    this.tabsBySession.clear();
    this.tabsById.clear();
  }

  /** Discovery descriptor while connected (type `cdp`, preferred over the in-app browser). */
  descriptors(): BrowserBackendDescriptor[] {
    if (!this.connection || this.state.state !== "connected") return [];
    return [buildUserChromeDescriptor(this.browserId, this.generation, this.backendType)];
  }

  owns(browserId: string | undefined): boolean {
    return typeof browserId === "string" && browserId.startsWith(USER_CHROME_BROWSER_ID_PREFIX);
  }

  private handleEvent(event: CdpEvent): void {
    const params = record(event.params);
    if (event.method === "Target.targetDestroyed") {
      const targetId = params.targetId;
      for (const [cdpSession, tab] of this.tabsBySession) {
        if (tab.targetId === targetId || (typeof params.sessionId === "string" && cdpSession === params.sessionId)) {
          this.removeTab(tab);
        }
      }
      return;
    }
    if (event.method === "Target.detachedFromTarget") {
      const detachedSessionId = params.sessionId;
      const tab = typeof detachedSessionId === "string" ? this.tabsBySession.get(detachedSessionId) : undefined;
      // A detached child target must not revoke the owning Orvlet tab.
      if (tab && tab.sessionId === detachedSessionId) this.removeTab(tab);
      return;
    }
    if (event.method === "Target.targetInfoChanged") {
      const info = record(params.targetInfo);
      for (const tab of this.tabsBySession.values()) {
        if (tab.targetId === info.targetId) tab.applyTargetInfo(info);
      }
      return;
    }
    if (event.sessionId) this.tabsBySession.get(event.sessionId)?.handleEvent(event);
  }

  private removeTab(tab: UserChromeTab): void {
    tab.closed = true;
    tab.failPending(new Error("The Chrome tab was closed."));
    this.tabsBySession.delete(tab.sessionId);
    this.tabsById.delete(tab.tabId);
  }

  private scopeFor(input: UserChromeExecuteInput): Scope {
    const tabs = new Map<string, UserChromeTab>();
    for (const tabId of input.taskScope?.tabIds ?? []) {
      const tab = this.tabsById.get(tabId);
      if (tab && !tab.closed) tabs.set(tabId, tab);
    }
    const activeTabId = input.taskScope?.activeTabId;
    return { tabs, ...(activeTabId && tabs.has(activeTabId) ? { activeTabId } : {}) };
  }

  private async createTab(scope: Scope): Promise<UserChromeTab> {
    const connection = this.connection;
    if (!connection) throw new Error("Your Chrome is not connected.");
    const created = record(
      await connection.send("Target.createTarget", { url: "about:blank", background: false }),
    );
    const targetId = String(created.targetId ?? "");
    const attached = record(
      await connection.send("Target.attachToTarget", { targetId, flatten: true }),
    );
    const sessionId = String(attached.sessionId ?? "");
    if (!targetId || !sessionId) throw new Error("Chrome did not open a tab.");
    const tab = new UserChromeTab(`chrome-tab:${targetId}`, targetId, sessionId, connection);
    this.tabsBySession.set(sessionId, tab);
    this.tabsById.set(tab.tabId, tab);
    scope.tabs.set(tab.tabId, tab);
    scope.activeTabId = tab.tabId;
    await tab.initialize();
    return tab;
  }

  private resolveTab(scope: Scope, tabId: string | undefined): UserChromeTab | undefined {
    if (tabId) return scope.tabs.get(tabId);
    return (
      (scope.activeTabId ? scope.tabs.get(scope.activeTabId) : undefined) ??
      [...scope.tabs.values()].at(-1)
    );
  }

  private withMeta(
    result: PartialResult,
    scope: Scope,
    startedAt: number,
    tab?: UserChromeTab,
    closed = false,
  ): BrowserCommandResult {
    return {
      ...result,
      elapsedMs: Date.now() - startedAt,
      meta: {
        browserUse: true,
        backendType: this.backendType,
        browserId: this.browserId,
        browserGeneration: this.generation,
        openTabIds: [...scope.tabs.keys()],
        ...(tab
          ? { tabId: tab.tabId, currentUrl: tab.url, lifecycle: closed ? "closed" : "active" }
          : {}),
      },
    };
  }

  async execute(input: UserChromeExecuteInput): Promise<BrowserCommandResult> {
    const startedAt = Date.now();
    if (
      !this.connection ||
      input.browserId !== this.browserId ||
      (input.browserGeneration !== undefined && input.browserGeneration !== this.generation)
    ) {
      return {
        ok: false,
        error: {
          code: "backend_unavailable",
          message: "Your Chrome is no longer connected. Call agent.browsers.list() again.",
          sideEffect: "none",
        },
        elapsedMs: 0,
      };
    }
    const scope = this.scopeFor(input);
    const { command } = input;
    try {
      if (UNSUPPORTED_USER_CHROME_COMMANDS.has(command.method))
        return this.withMeta(unsupported(command.method), scope, startedAt);
      switch (command.method) {
        case "list": {
          const tabs = [...scope.tabs.values()];
          await Promise.allSettled(tabs.map((tab) => tab.refreshState()));
          return this.withMeta(
            { ok: true, tabs: tabs.map((tab) => tab.summary(tab.tabId === scope.activeTabId)) },
            scope,
            startedAt,
          );
        }
        case "newTab": {
          const tab = await this.createTab(scope);
          return this.withMeta({ ok: true, tab: tab.summary(true) }, scope, startedAt, tab);
        }
        case "listUserTabs": return this.withMeta({ ok: true, userTabs: [] }, scope, startedAt);
        case "nameSession":
        case "turnEnded":
        case "cancelRequest":
        case "capabilities":
        case "finalize":
        case "finalizeTabs":
        case "markDeliverable":
        case "markHandoff":
          return this.withMeta({ ok: true }, scope, startedAt);
        case "closeSession": {
      for (const tab of scope.tabs.values()) {
            this.tabsBySession.delete(tab.sessionId);
            this.tabsById.delete(tab.tabId);
            void this.connection
              .send("Target.detachFromTarget", { sessionId: tab.sessionId })
              .catch(() => undefined);
          }
          scope.tabs.clear();
          return this.withMeta({ ok: true }, scope, startedAt);
        }
        case "playwrightWaitForTimeout": {
          const completed = await delay(command.timeoutMs, input.signal);
          return this.withMeta(
            completed
              ? { ok: true }
              : { ok: false, error: { code: "cancelled", message: "Browser command cancelled" } },
            scope,
            startedAt,
          );
        }
        default:
          break;
      }
      const tabId = "tabId" in command ? command.tabId : undefined;
      let tab = this.resolveTab(scope, tabId);
      if (!tab && tabId) {
        return this.withMeta(
          {
            ok: false,
            error: {
              code: "backend_unavailable",
              message: `Chrome tab '${tabId}' is not one of this task's tabs. Call browser.tabs.list() again.`,
              sideEffect: "none",
            },
          },
          scope,
          startedAt,
        );
      }
      tab ??= await this.createTab(scope);
      const { grants } = this.deps;
      const denied = grants && (await userChromeSiteGate(grants, tab.url, command));
      if (denied) return this.withMeta(denied, scope, startedAt, tab);
      const accountAction: BrowserAccountActionContext = {
        scope: {
          sessionId: input.sessionId ?? "",
          browserId: this.browserId,
          browserGeneration: this.generation, tabId: tab.tabId },
        ...(input.accountActionApproval ? { approval: input.accountActionApproval } : {}),
        command,
      };
      let result = await executeUserChromeTabCommand(
        { connection: this.connection, removeTab: (closedTab) => this.removeTab(closedTab) },
        scope, tab, command, input.signal, accountAction,
      );
      if (grants && command.method !== "close") result = await userChromeParkAfterRedirect(grants, tab, result);
      return this.withMeta(result, scope, startedAt, tab, command.method === "close");
    } catch (error) {
      return this.withMeta(
        {
          ok: false,
          error: {
            code: input.signal?.aborted ? "cancelled" : "execution_error",
            message: error instanceof Error ? error.message : String(error),
          },
        },
        scope,
        startedAt,
      );
    }
  }
}
