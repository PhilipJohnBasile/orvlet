// Site permissions follow the tab's owner, not its profile (specs/browser-use.md, "Site
// permissions"): only a tab the user controls gets the user's Allow settings. Uses Main's real
// BrowserGuestManager with fake guests. Run:
//   pnpm exec tsx --experimental-test-module-mocks --test tests/browser-site-permissions-owner.test.ts
import assert from "node:assert/strict";
import { mock, test } from "node:test";

const guests = new Map<number, FakeGuest>();

class FakeGuest {
  readonly hostWebContents = { getZoomFactor: () => 1 };
  readonly mainFrame = {} as never;
  readonly debugger = {
    isAttached: () => false,
    attach: () => undefined,
    detach: () => undefined,
    sendCommand: async () => ({}),
    on: () => undefined,
    removeListener: () => undefined,
  };
  constructor(readonly id: number) {
    guests.set(id, this);
  }
  getType() {
    return "webview";
  }
  isDestroyed() {
    return false;
  }
  getZoomFactor() {
    return 1;
  }
  setZoomFactor() {}
  getURL() {
    return "https://meet.example.com/";
  }
  getTitle() {
    return "Meet";
  }
  once() {}
  stop() {}
  close() {}
  async executeJavaScript() {
    return { width: 1200, height: 800 };
  }
}

const openedExternally: string[] = [];
mock.module("electron", {
  namedExports: {
    webContents: { fromId: (id: number) => guests.get(id) },
    shell: {
      openExternal: async (url: string) => {
        openedExternally.push(url);
      },
    },
  },
});

const { BrowserGuestManager } = await import("../packages/desktop/src/main/browserView/browserGuestManager.ts");
const { decideDesktopPermission } = await import("../packages/desktop/src/main/desktopRendererSecurityPolicy.ts");
const { attachEmbeddedBrowserWindowOpenHandler } = await import("../packages/desktop/src/main/embeddedBrowserWindowOpen.ts");

const SITES = { "https://meet.example.com": { media: "allow" as const } };

test("only a tab the user controls gets the user's site settings", () => {
  const manager = new BrowserGuestManager(undefined, 1_000, undefined, undefined, undefined, undefined, undefined, undefined, {}, undefined, 60_000);
  try {
    // The decision Main makes: site settings only when the owner is the user.
    const allowed = (guestId: number) =>
      decideDesktopPermission({
        surface: "embedded-browser",
        permission: "media",
        requestingUrl: "https://meet.example.com/room",
        isAppUrl: () => false,
        sitePermissions: manager.isUserControlledGuest(guestId) ? SITES : undefined,
      });

    new FakeGuest(301);
    assert.equal(manager.attachGuest("browser:user", 301, { windowId: 1, workspaceKey: "/work/app", sessionId: "session-1" }).ok, true);
    assert.equal(manager.isUserControlledGuest(301), true);
    assert.equal(allowed(301), true, "the user's own tab");

    // An agent tab, even in the shared profile (the profile is not part of the decision).
    new FakeGuest(302);
    assert.equal(manager.attachGuest("browser:agent", 302, { windowId: 1 }).ok, true);
    assert.equal(manager.isUserControlledGuest(302), false);
    assert.equal(allowed(302), false, "an agent tab never gets the user's grant");

    // Unknown web contents (not attached, service worker, destroyed).
    assert.equal(manager.isUserControlledGuest(999), false);
    assert.equal(allowed(999), false);

    // An agent claims the user's tab: no grant while claimed; back after release.
    const internals = manager as unknown as {
      tabs: Map<string, { owner: Record<string, unknown> }>;
      claimTab(tab: unknown, context: unknown): unknown;
      releaseToUser(tab: unknown): void;
    };
    const tab = internals.tabs.get("browser:user")!;
    internals.claimTab(tab, { ...tab.owner, requestId: "claim-1", browserId: "iab", browserGeneration: 0 });
    assert.equal(manager.isUserControlledGuest(301), false, "claimed by an agent");
    assert.equal(allowed(301), false);
    internals.releaseToUser(tab);
    assert.equal(manager.isUserControlledGuest(301), true, "released to the user");
    assert.equal(allowed(301), true);
  } finally {
    manager.disposeAll();
  }
});

test("a popup inherits its opener's owner: popups of agent or claimed tabs never get the user's grants", () => {
  const manager = new BrowserGuestManager(undefined, 1_000, undefined, undefined, undefined, undefined, undefined, undefined, {}, undefined, 60_000);
  try {
    new FakeGuest(401);
    assert.equal(manager.attachGuest("browser:user-tab", 401, { windowId: 1, workspaceKey: "/work/app", sessionId: "session-1" }).ok, true);
    new FakeGuest(402);
    assert.equal(manager.attachGuest("browser:agent-tab", 402, { windowId: 1 }).ok, true);

    // The window-open handler Main installs on each guest: the popup is denied as a window and sent
    // to the window as a new tab, named by Main when the opener is not the user's.
    const opened = (openerId: number, disposition = "foreground-tab") => {
      const sent: Array<{ popupTabId?: string; url: string }> = [];
      let handler: ((details: { url: string; disposition: string }) => unknown) | undefined;
      const guest = {
        id: openerId,
        on: () => undefined,
        setWindowOpenHandler: (next: typeof handler) => {
          handler = next;
        },
      };
      attachEmbeddedBrowserWindowOpenHandler({
        guestWebContents: guest as never,
        hostWebContents: { send: (_channel: string, payload: { popupTabId?: string; url: string }) => sent.push(payload) } as never,
        resolveBrowserViewOwner: (id) => manager.getTabOwnerByWebContentsId(id) ?? undefined,
        reservePopupTab: (id) => manager.reservePopupTab(id),
        logger: { warn: () => undefined },
      });
      assert.deepEqual(handler!({ url: "https://meet.example.com/popup", disposition }), { action: "deny" });
      return sent[0];
    };

    // A popup of the user's own tab is an ordinary user tab; a background-tab popup of it may go to
    // the user's own browser.
    assert.equal(opened(401)!.popupTabId, undefined);
    assert.equal(opened(401, "background-tab"), undefined);
    assert.deepEqual(openedExternally, ["https://meet.example.com/popup"]);

    // A popup of an agent tab: Main names the tab; the tab attached under that name is not the user's.
    const fromAgent = opened(402)!.popupTabId!;
    assert.match(fromAgent, /^browser:agent-popup:/u);
    // An agent tab's popup never opens in the user's own browser, even as a background tab.
    assert.match(opened(402, "background-tab")!.popupTabId!, /^browser:agent-popup:/u);
    assert.equal(openedExternally.length, 1);
    new FakeGuest(403);
    assert.equal(manager.attachGuest(fromAgent, 403, { windowId: 1, workspaceKey: "/work/app", sessionId: "session-1" }).ok, true);
    assert.equal(manager.isUserControlledGuest(403), false, "a popup of an agent tab gets no user grant");

    // A popup of a claimed user tab stays the agent's after the opener is released.
    const internals = manager as unknown as {
      tabs: Map<string, { owner: Record<string, unknown> }>;
      claimTab(tab: unknown, context: unknown): unknown;
      releaseToUser(tab: unknown): void;
    };
    const userTab = internals.tabs.get("browser:user-tab")!;
    internals.claimTab(userTab, { ...userTab.owner, requestId: "claim-2", browserId: "iab", browserGeneration: 0 });
    const fromClaimed = opened(401)!.popupTabId!;
    assert.ok(fromClaimed);
    new FakeGuest(404);
    assert.equal(manager.attachGuest(fromClaimed, 404, { windowId: 1, workspaceKey: "/work/app", sessionId: "session-1" }).ok, true);
    internals.releaseToUser(userTab);
    assert.equal(manager.isUserControlledGuest(401), true, "the opener is the user's again");
    assert.equal(manager.isUserControlledGuest(404), false, "its popup stays the agent's");

    // A popup of an unknown web contents is not the user's either.
    assert.ok(manager.reservePopupTab(999));
  } finally {
    manager.disposeAll();
  }
});

test("an agent popup's tab fails closed: after a restart it still never gets the user's grants", () => {
  // A new manager (a restart) has no memory of the popup; the id alone carries the mark.
  const manager = new BrowserGuestManager(undefined, 1_000, undefined, undefined, undefined, undefined, undefined, undefined, {}, undefined, 60_000);
  try {
    new FakeGuest(501);
    assert.equal(manager.attachGuest("browser:agent-popup:1234", 501, { windowId: 1, workspaceKey: "/work/app", sessionId: "session-1" }).ok, true);
    assert.equal(manager.isUserControlledGuest(501), false);
    new FakeGuest(502);
    assert.equal(manager.attachGuest("browser:ordinary", 502, { windowId: 1, workspaceKey: "/work/app", sessionId: "session-1" }).ok, true);
    assert.equal(manager.isUserControlledGuest(502), true);
  } finally {
    manager.disposeAll();
  }
});
