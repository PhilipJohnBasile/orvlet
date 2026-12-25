import type { BrowserDialog, BrowserTabSummary } from "@orvlet/shared";
import type { ControlledView } from "../browserView/browserCommandTypes.js";
import { BrowserPageLogStore } from "../browserView/browserPageLogs.js";
import type { CdpConnection, CdpEvent } from "./cdpConnection.js";

/**
 * One agent-created tab in the user's Chrome: its CDP target session, cached page state for the
 * shared command executor, JavaScript dialog state and console/network recorder.
 */

const LOAD_TIMEOUT_MS = 30_000;
const DEFAULT_VIEWPORT = { width: 1280, height: 720 };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function consoleLevel(type: unknown): "debug" | "info" | "warning" | "error" {
  if (type === "error" || type === "assert") return "error";
  if (type === "warning") return "warning";
  if (type === "debug" || type === "trace" || type === "verbose") return "debug";
  return "info";
}

function remoteObjectText(value: unknown): string {
  const object = record(value);
  if (object.value !== undefined) {
    return typeof object.value === "string" ? object.value : JSON.stringify(object.value);
  }
  if (typeof object.description === "string") return object.description;
  if (typeof object.unserializableValue === "string") return object.unserializableValue;
  return String(object.type ?? "");
}

export class UserChromeTab {
  readonly logs = new BrowserPageLogStore();
  url = "about:blank";
  title = "";
  canGoBack = false;
  canGoForward = false;
  viewport = { ...DEFAULT_VIEWPORT };
  dialog: BrowserDialog | null = null;
  closed = false;
  private loadWaiters: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];

  constructor(
    readonly tabId: string,
    readonly targetId: string,
    readonly sessionId: string,
    private readonly connection: CdpConnection,
  ) {}

  send(method: string, params?: unknown, childSessionId?: string): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("The Chrome tab is closed."));
    return this.connection.send(method, params, childSessionId ?? this.sessionId);
  }

  /** Enables the domains the executor and the recorder rely on. */
  async initialize(): Promise<void> {
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await Promise.allSettled([this.send("Network.enable"), this.send("Log.enable")]);
    await this.send("Page.bringToFront").catch(() => undefined);
    await this.refreshState();
  }

  handleEvent(event: CdpEvent): void {
    if (event.sessionId !== this.sessionId) return;
    const params = record(event.params);
    switch (event.method) {
      case "Page.loadEventFired":
        this.settleLoad();
        return;
      case "Page.frameNavigated": {
        const frame = record(params.frame);
        if (!frame.parentId && typeof frame.url === "string") this.url = frame.url;
        return;
      }
      case "Page.javascriptDialogOpening": {
        const type = params.type;
        this.dialog = {
          type: type === "confirm" || type === "prompt" || type === "beforeunload" ? type : "alert",
          message: typeof params.message === "string" ? params.message : "",
          ...(typeof params.defaultPrompt === "string"
            ? { defaultPrompt: params.defaultPrompt }
            : {}),
        };
        return;
      }
      case "Page.javascriptDialogClosed":
        this.dialog = null;
        return;
      case "Runtime.consoleAPICalled": {
        const callFrames = record(params.stackTrace).callFrames;
        const frame = record(Array.isArray(callFrames) ? callFrames[0] : undefined);
        this.logs.recordConsole({
          level: consoleLevel(params.type),
          text: (Array.isArray(params.args) ? params.args : []).map(remoteObjectText).join(" "),
          url: frame.url,
          lineNumber: typeof frame.lineNumber === "number" ? frame.lineNumber + 1 : undefined,
        });
        return;
      }
      case "Runtime.exceptionThrown": {
        const details = record(params.exceptionDetails);
        const exception = record(details.exception);
        this.logs.recordConsole({
          level: "error",
          text:
            typeof exception.description === "string"
              ? `Uncaught ${exception.description}`
              : String(details.text ?? "Uncaught exception"),
          url: details.url,
          lineNumber: typeof details.lineNumber === "number" ? details.lineNumber + 1 : undefined,
        });
        return;
      }
      case "Log.entryAdded": {
        const entry = record(params.entry);
        this.logs.recordConsole({
          level: entry.level === "verbose" ? "debug" : entry.level,
          text: entry.text,
          url: entry.url,
          lineNumber: entry.lineNumber,
        });
        return;
      }
      default:
        if (event.method.startsWith("Network.")) {
          this.logs.handleCdpEvent(
            event.method,
            event.params,
            async (requestId) =>
              (await this.send("Network.getResponseBody", { requestId })) as {
                body: string;
                base64Encoded: boolean;
              },
          );
        }
    }
  }

  applyTargetInfo(info: Record<string, unknown>): void {
    if (typeof info.url === "string") this.url = info.url;
    if (typeof info.title === "string") this.title = info.title;
  }

  /** Reads the page's URL, title, history position and viewport over CDP. */
  async refreshState(): Promise<void> {
    const [page, history] = await Promise.allSettled([
      this.evaluate(
        "({ url: location.href, title: document.title, width: innerWidth, height: innerHeight })",
      ),
      this.send("Page.getNavigationHistory"),
    ]);
    if (page.status === "fulfilled") {
      const value = record(page.value);
      if (typeof value.url === "string") this.url = value.url;
      if (typeof value.title === "string") this.title = value.title;
      if (typeof value.width === "number" && typeof value.height === "number") {
        this.viewport = { width: Math.round(value.width), height: Math.round(value.height) };
      }
    }
    if (history.status === "fulfilled") {
      const value = record(history.value);
      const index = typeof value.currentIndex === "number" ? value.currentIndex : 0;
      const entries = Array.isArray(value.entries) ? value.entries : [];
      this.canGoBack = index > 0;
      this.canGoForward = index < entries.length - 1;
    }
  }

  async evaluate(expression: string): Promise<unknown> {
    const result = record(
      await this.send("Runtime.evaluate", {
        expression,
        returnByValue: true,
        awaitPromise: true,
        userGesture: true,
      }),
    );
    const exception = record(result.exceptionDetails);
    if (result.exceptionDetails) {
      const description = record(exception.exception).description;
      throw new Error(typeof description === "string" ? description : String(exception.text));
    }
    return record(result.result).value;
  }

  private settleLoad(): void {
    const waiters = this.loadWaiters;
    this.loadWaiters = [];
    for (const waiter of waiters) waiter.resolve();
  }

  failPending(error: Error): void {
    const waiters = this.loadWaiters;
    this.loadWaiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }

  private async navigate(url: string): Promise<void> {
    const loaded = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("Navigation timed out")), LOAD_TIMEOUT_MS);
      this.loadWaiters.push({
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      });
    });
    const result = record(await this.send("Page.navigate", { url }));
    if (typeof result.errorText === "string" && result.errorText) {
      this.failPending(new Error(result.errorText));
      await loaded.catch(() => undefined);
      await this.refreshState();
      throw new Error(result.errorText);
    }
    if (!result.loaderId) this.settleLoad();
    await loaded;
    await this.refreshState();
  }

  private async goInHistory(delta: number): Promise<void> {
    const history = record(await this.send("Page.getNavigationHistory"));
    const entries = Array.isArray(history.entries) ? history.entries : [];
    const index = (typeof history.currentIndex === "number" ? history.currentIndex : 0) + delta;
    const entry = record(entries[index]);
    if (typeof entry.id !== "number") return;
    await this.send("Page.navigateToHistoryEntry", { entryId: entry.id });
  }

  /** The command executor's view of this tab. */
  toControlledView(): ControlledView {
    return {
      webContents: {
        loadURL: (url) => this.navigate(url),
        getURL: () => this.url,
        getTitle: () => this.title,
        canGoBack: () => this.canGoBack,
        canGoForward: () => this.canGoForward,
        goBack: () => void this.goInHistory(-1).catch(() => undefined),
        goForward: () => void this.goInHistory(1).catch(() => undefined),
        reload: () => void this.send("Page.reload").catch(() => undefined),
        executeJavaScript: (script) => this.evaluate(script),
      },
      cdp: { send: (method, params, sessionId) => this.send(method, params, sessionId) },
    };
  }

  summary(active: boolean): BrowserTabSummary {
    return {
      tabId: this.tabId,
      url: this.url,
      title: this.title,
      viewport: { ...this.viewport },
      ...(active ? { active: true } : {}),
      lifecycle: "active",
    };
  }
}
