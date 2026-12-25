// A TabDriver over the pinned headless Chrome (specs/environment-browser-tabs.md, row 3028). The browser starts
// on the first tab and is closed with the host; pages are kept by handle. Every page is handed to `attachPage`
// before its first navigation (the remote tab bridge, row 3055), and a popup page is adopted as its own tab.
import { chromium, type Browser, type BrowserContext, type Page } from "playwright-core";
import type { TabDriver } from "@orvlet/shared/environment-browser-tabs";
import { MUTE_AUDIO_ARG, type BridgePage } from "@orvlet/shared/remote-tab-bridge";

export interface PlaywrightTabDriverHooks {
  /** Called with each new page (keyed by driver handle) before it navigates anywhere. */
  attachPage?(handle: string, page: BridgePage): Promise<void>;
}

export type PlaywrightTabDriver = TabDriver & {
  shutdown(): Promise<void>;
  /** Registers a popup page under a new handle (and attaches it); returns the handle. */
  adoptPage(page: Page): string;
  pageInfo(handle: string): Promise<{ title: string; url: string }>;
};

export function createPlaywrightTabDriver(
  resolveExecutable: () => Promise<string>,
  hooks: PlaywrightTabDriverHooks = {},
): PlaywrightTabDriver {
  let browser: Promise<Browser> | undefined;
  let context: Promise<BrowserContext> | undefined;
  const pages = new Map<string, Page>();
  let counter = 0;
  const page = (handle: string): Page => {
    const found = pages.get(handle);
    if (!found) throw new Error("That tab is gone.");
    return found;
  };
  const ensureContext = (): Promise<BrowserContext> => {
    browser ??= resolveExecutable().then((executablePath) => chromium.launch({ executablePath, headless: true, args: [MUTE_AUDIO_ARG] }));
    context ??= browser.then((opened) => opened.newContext({ acceptDownloads: true }));
    return context;
  };
  const register = (opened: Page): string => {
    const handle = `tab-${++counter}`;
    pages.set(handle, opened);
    return handle;
  };
  return {
    async open(url) {
      const opened = await (await ensureContext()).newPage();
      const handle = register(opened);
      await hooks.attachPage?.(handle, opened as unknown as BridgePage);
      await opened.goto(url);
      return { handle, title: await opened.title(), url: opened.url() };
    },
    adoptPage(opened) {
      const handle = register(opened);
      void hooks.attachPage?.(handle, opened as unknown as BridgePage).catch(() => undefined);
      return handle;
    },
    async pageInfo(handle) {
      const target = page(handle);
      return { title: await target.title().catch(() => ""), url: target.url() };
    },
    async navigate(handle, url) {
      const target = page(handle);
      await target.goto(url);
      return { title: await target.title(), url: target.url() };
    },
    evaluate: async (handle, expression) => page(handle).evaluate(expression),
    screenshot: async (handle) => new Uint8Array(await page(handle).screenshot({ type: "png" })),
    type: async (handle, text) => page(handle).keyboard.type(text),
    click: async (handle, x, y) => page(handle).mouse.click(x, y),
    close: async (handle) => {
      await pages.get(handle)?.close().catch(() => undefined);
      pages.delete(handle);
    },
    async shutdown() {
      const current = browser;
      browser = undefined;
      context = undefined;
      pages.clear();
      await (await current)?.close().catch(() => undefined);
    },
  };
}
