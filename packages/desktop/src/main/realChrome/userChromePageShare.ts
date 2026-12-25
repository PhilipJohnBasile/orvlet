import type { UserChromePage, UserChromeTabInfo } from "./userChromeExtensionProtocol.js";

const REQUEST_TIMEOUT_MS = 10_000;

export interface PageShareTransport {
  post(message: unknown): boolean;
}

export interface PageShareEvent {
  kind: "selection" | "ask";
  page: UserChromePage;
}

export type PageShareInbound =
  | { type: "pageResponse"; id: number; tabs?: UserChromeTabInfo[]; page?: UserChromePage; error?: string }
  | ({ type: "pageShare" } & PageShareEvent);

interface Pending {
  resolve: (value: { tabs?: UserChromeTabInfo[]; page?: UserChromePage }) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Main-side half of "mention open tabs / send selection" (specs/browser-extension-page-share.md).
 * Correlates user-triggered requests with extension responses and forwards user-triggered shares.
 * Keeps no page text after delivery.
 */
export class UserBrowserPageChannel {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly listeners = new Set<(event: PageShareEvent) => void>();

  constructor(
    private readonly transport: PageShareTransport,
    private readonly timeoutMs = REQUEST_TIMEOUT_MS,
  ) {}

  onShare(listener: (event: PageShareEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async listTabs(): Promise<UserChromeTabInfo[]> {
    return (await this.request({ op: "listTabs" })).tabs ?? [];
  }

  async tabText(tabId: number): Promise<UserChromePage> {
    const { page } = await this.request({ op: "tabText", tabId });
    if (!page) throw new Error("The browser extension returned no page.");
    return page;
  }

  handle(message: PageShareInbound): void {
    if (message.type === "pageShare") {
      for (const listener of this.listeners) listener({ kind: message.kind, page: message.page });
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    clearTimeout(entry.timer);
    if (message.error !== undefined) entry.reject(new Error(message.error));
    else entry.resolve({ tabs: message.tabs, page: message.page });
  }

  closeAll(reason = "The browser extension disconnected."): void {
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
  }

  private request(input: { op: "listTabs" | "tabText"; tabId?: number }) {
    const id = this.nextId++;
    return new Promise<{ tabs?: UserChromeTabInfo[]; page?: UserChromePage }>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("The browser extension did not answer in time."));
      }, this.timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, reject, timer });
      const sent = this.transport.post({ type: "pageRequest", id, ...input });
      if (!sent) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error("Connect the Orvlet browser extension first."));
      }
    });
  }
}
