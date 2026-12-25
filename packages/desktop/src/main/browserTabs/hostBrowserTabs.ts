// The host's environment-owned browser tabs (specs/environment-browser-tabs.md, row 3028): the tab registry, the
// pinned headless Chrome that opens on the first tab, and device presence (a device that goes quiet for a minute
// leaves, which releases any control it held; the tabs stay). The remote tab bridge and its device channel
// (row 3055) are created here over the same pages, so the shipped listener emits clipboard, file-picker,
// download and popup events to whichever paired device controls a tab.
import { EnvironmentBrowserTabs, type TabDriver } from "@orvlet/shared/environment-browser-tabs";
import { RemoteTabBridge, type BridgeEvent, type BridgePage } from "@orvlet/shared/remote-tab-bridge";
import type { BrowserTabsBackend } from "../remoteControl/remoteControlBrowserTabs.js";
import { RemoteBrowserChannel } from "../remoteControl/remoteControlBrowserChannel.js";
import { ensurePinnedChrome, pinnedChromeState, type PinnedChromeOptions } from "./pinnedChrome.js";
import { createPlaywrightTabDriver, type PlaywrightTabDriver } from "./playwrightTabDriver.js";
import type { Page } from "playwright-core";

export const BROWSER_TABS_DEVICE_QUIET_MS = 60_000;

export function createHostBrowserTabs(options: {
  chrome: PinnedChromeOptions;
  /** Tests inject a driver; the product uses the pinned Chrome. */
  driver?: TabDriver;
  now?: () => number;
  quietMs?: number;
}): BrowserTabsBackend & { shutdown(): Promise<void>; sweep(): void } {
  const now = options.now ?? Date.now;
  const quietMs = options.quietMs ?? BROWSER_TABS_DEVICE_QUIET_MS;
  let tabs: EnvironmentBrowserTabs;
  let playwright: PlaywrightTabDriver | undefined;
  // The bridge is keyed by driver handle (a page exists before the registry names it); events are
  // translated to registry tab ids as they leave, which is what devices list and control.
  const toTabId = (handle: string): string => tabs.tabIdForHandle(handle) ?? handle;
  const bridge = new RemoteTabBridge({
    controllerOf: (handle) => tabs.controllerForHandle(handle),
    emit: (deviceId, event: BridgeEvent) => {
      const translated: BridgeEvent =
        event.kind === "popup"
          ? { ...event, tabId: toTabId(event.tabId), popupTabId: toTabId(event.popupTabId) }
          : { ...event, tabId: toTabId(event.tabId) };
      channel.push(deviceId, translated);
    },
    openPopup: (page: BridgePage, openerHandle: string) => {
      if (!playwright) return openerHandle;
      const handle = playwright.adoptPage(page as unknown as Page);
      tabs.adopt(handle, { title: "", url: "" }, "user");
      setTimeout(() => {
        void playwright?.pageInfo(handle).then((info) => tabs.notePageInfo(handle, info)).catch(() => undefined);
      }, 750).unref?.();
      return handle;
    },
  });
  const channel = new RemoteBrowserChannel(bridge);
  playwright = options.driver
    ? undefined
    : createPlaywrightTabDriver(() => ensurePinnedChrome(options.chrome), {
        attachPage: (handle, page) => bridge.attach(handle, page),
      });
  tabs = new EnvironmentBrowserTabs(options.driver ?? playwright!, {
    onTabClosed: async (tabId) => {
      const handle = tabs.handleOf(tabId);
      if (handle) await bridge.tabClosed(handle);
    },
  });
  const lastSeen = new Map<string, number>();
  const sweep = () => {
    for (const [deviceId, at] of lastSeen) {
      if (now() - at > quietMs) {
        lastSeen.delete(deviceId);
        tabs.disconnect(deviceId);
      }
    }
  };
  const timer = setInterval(sweep, Math.max(1_000, Math.floor(quietMs / 4)));
  timer.unref?.();
  return {
    tabs,
    browser: channel,
    chromeState: () => pinnedChromeState(options.chrome),
    seen: (deviceId) => {
      lastSeen.set(deviceId, now());
    },
    sweep,
    async shutdown() {
      clearInterval(timer);
      await bridge.dispose().catch(() => undefined);
      await playwright?.shutdown();
    },
  };
}
