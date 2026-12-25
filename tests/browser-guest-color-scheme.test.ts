// BrowserGuestManager prefers-color-scheme emulation (specs/project-environments.md, "Color scheme").
// Run with: pnpm exec tsx --test --experimental-test-module-mocks tests/browser-guest-color-scheme.test.ts
import assert from "node:assert/strict";
import { mock, test } from "node:test";

interface SentCommand {
  guestId: number;
  method: string;
  params: unknown;
}

const sent: SentCommand[] = [];
const guests = new Map<number, FakeGuest>();

class FakeGuest {
  attached = false;
  destroyed = false;
  onSendCommand?: (method: string, params: unknown) => Promise<void>;
  readonly hostWebContents = { getZoomFactor: () => 1 };
  readonly mainFrame = {} as never;
  readonly debugger = {
    isAttached: () => this.attached,
    attach: () => {
      this.attached = true;
    },
    detach: () => {
      this.attached = false;
    },
    sendCommand: async (method: string, params?: unknown) => {
      if (!this.attached) throw new Error("debugger is not attached");
      sent.push({ guestId: this.id, method, params });
      await this.onSendCommand?.(method, params);
      return {};
    },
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
    return this.destroyed;
  }
  getZoomFactor() {
    return 1;
  }
  setZoomFactor() {}
  getURL() {
    return "http://localhost:5173/";
  }
  getTitle() {
    return "Preview";
  }
  once() {}
  stop() {}
  close() {}
  async executeJavaScript() {
    return { width: 1200, height: 800 };
  }
}

mock.module("electron", {
  namedExports: {
    webContents: { fromId: (id: number) => guests.get(id) },
  },
});

const { BrowserGuestManager, buildColorSchemeMediaParams } =
  await import("../packages/desktop/src/main/browserView/browserGuestManager.js");

const WINDOW_ID = 7;

function createManager() {
  // Long idle release so the CDP session stays attached unless a test detaches it.
  return new BrowserGuestManager(
    undefined,
    1_000,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {},
    undefined,
    60_000,
  );
}

function attach(manager: InstanceType<typeof BrowserGuestManager>, tabId: string, guestId: number) {
  const guest = new FakeGuest(guestId);
  const result = manager.attachGuest(tabId, guestId, {
    windowId: WINDOW_ID,
    workspaceKey: "/work/app",
    sessionId: "session-1",
  });
  assert.equal(result.ok, true, JSON.stringify(result));
  return guest;
}

const colorCommands = (guestId?: number) =>
  sent.filter(
    (command) =>
      command.method === "Emulation.setEmulatedMedia" &&
      (guestId === undefined || command.guestId === guestId),
  );

test("sets prefers-color-scheme on the tab's guest and resets it with null", async () => {
  sent.length = 0;
  const manager = createManager();
  try {
    attach(manager, "browser:a", 101);
    await manager.setColorSchemeFromRenderer("browser:a", "dark", WINDOW_ID);
    assert.deepEqual(colorCommands(101).at(-1)?.params, {
      features: [{ name: "prefers-color-scheme", value: "dark" }],
    });
    await manager.setColorSchemeFromRenderer("browser:a", null, WINDOW_ID);
    assert.deepEqual(colorCommands(101).at(-1)?.params, {
      features: [{ name: "prefers-color-scheme", value: "" }],
    });
    assert.deepEqual(buildColorSchemeMediaParams("light"), {
      features: [{ name: "prefers-color-scheme", value: "light" }],
    });
  } finally {
    manager.disposeAll();
  }
});

test("rejects unknown tabs, tabs of another window and invalid schemes", async () => {
  sent.length = 0;
  const manager = createManager();
  try {
    await assert.rejects(
      manager.setColorSchemeFromRenderer("browser:missing", "dark", WINDOW_ID),
      /unavailable for color scheme update/,
    );
    attach(manager, "browser:b", 201);
    await assert.rejects(
      manager.setColorSchemeFromRenderer("browser:b", "dark", WINDOW_ID + 1),
      /unavailable for color scheme update/,
    );
    await assert.rejects(
      manager.setColorSchemeFromRenderer("browser:b", "sepia" as never, WINDOW_ID),
      /light, dark or null/,
    );
    assert.equal(colorCommands().length, 0);
  } finally {
    manager.disposeAll();
  }
});

test("re-applies the choice after the CDP session is re-attached and on a new guest", async () => {
  sent.length = 0;
  const manager = createManager();
  try {
    const first = attach(manager, "browser:c", 301);
    await manager.setColorSchemeFromRenderer("browser:c", "light", WINDOW_ID);
    const beforeDetach = colorCommands(301).length;

    // Idle release drops the CDP session (and with it the emulation); the next command re-attaches.
    first.debugger.detach();
    await manager.updateViewportFromRenderer("browser:c", { width: 800, height: 600 }, WINDOW_ID);
    const replayed = colorCommands(301).slice(beforeDetach);
    assert.equal(replayed.length, 1);
    assert.deepEqual(replayed[0]?.params, {
      features: [{ name: "prefers-color-scheme", value: "light" }],
    });
    const methods = sent.filter((command) => command.guestId === 301).map((c) => c.method);
    assert.ok(
      methods.lastIndexOf("Page.enable") < methods.lastIndexOf("Emulation.setEmulatedMedia"),
      "the replay follows Page.enable",
    );

    // The renderer recreated the <webview>: the new guest receives the stored choice.
    attach(manager, "browser:c", 302);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(colorCommands(302).at(-1)?.params, {
      features: [{ name: "prefers-color-scheme", value: "light" }],
    });
  } finally {
    manager.disposeAll();
  }
});

test("a tab reset to the system scheme is not re-emulated on a new guest", async () => {
  sent.length = 0;
  const manager = createManager();
  try {
    attach(manager, "browser:d", 401);
    await manager.setColorSchemeFromRenderer("browser:d", "dark", WINDOW_ID);
    await manager.setColorSchemeFromRenderer("browser:d", null, WINDOW_ID);
    attach(manager, "browser:d", 402);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(colorCommands(402).length, 0);
  } finally {
    manager.disposeAll();
  }
});

test("an active color scheme keeps the CDP session attached through idle release", async () => {
  sent.length = 0;
  // Short idle release: without a color scheme the session would be dropped after 20 ms, and the
  // emulation with it.
  const manager = new BrowserGuestManager(
    undefined,
    1_000,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    {},
    undefined,
    20,
  );
  const settle = () => new Promise((resolve) => setTimeout(resolve, 120));
  try {
    const guest = attach(manager, "browser:e", 501);
    await manager.setColorSchemeFromRenderer("browser:e", "light", WINDOW_ID);
    await settle();
    assert.equal(guest.debugger.isAttached(), true, "kept attached while light is emulated");
    await manager.setColorSchemeFromRenderer("browser:e", null, WINDOW_ID);
    await settle();
    assert.equal(guest.debugger.isAttached(), false, "released again once back to System");
  } finally {
    manager.disposeAll();
  }
});

test("emulation stays on the chosen tab, including after another tab is recreated", async () => {
  sent.length = 0;
  const manager = createManager();
  try {
    attach(manager, "browser:chosen", 601);
    attach(manager, "browser:other", 602);
    await manager.setColorSchemeFromRenderer("browser:chosen", "dark", WINDOW_ID);
    attach(manager, "browser:other", 603);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(colorCommands(602).length, 0);
    assert.equal(colorCommands(603).length, 0);
    assert.deepEqual(colorCommands(601).at(-1)?.params, buildColorSchemeMediaParams("dark"));
  } finally {
    manager.disposeAll();
  }
});

test("a rejected choice restores the accepted scheme and does not replay the rejected choice", async () => {
  sent.length = 0;
  const manager = createManager();
  try {
    const guest = attach(manager, "browser:failure", 701);
    await manager.setColorSchemeFromRenderer("browser:failure", "light", WINDOW_ID);
    guest.onSendCommand = async (method) => {
      if (method !== "Emulation.setEmulatedMedia") return;
      guest.onSendCommand = undefined;
      throw new Error("emulation rejected");
    };
    await assert.rejects(
      manager.setColorSchemeFromRenderer("browser:failure", "dark", WINDOW_ID),
      /emulation rejected/,
    );
    assert.deepEqual(colorCommands(701).at(-1)?.params, buildColorSchemeMediaParams("light"));
    attach(manager, "browser:failure", 702);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(colorCommands(702).at(-1)?.params, buildColorSchemeMediaParams("light"));
  } finally {
    manager.disposeAll();
  }
});

test("overlapping choices wait for failure rollback before applying the next selection", async () => {
  sent.length = 0;
  const manager = createManager();
  let rejectCommand!: (error: Error) => void;
  let commandStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    commandStarted = resolve;
  });
  const pending = new Promise<void>((_resolve, reject) => {
    rejectCommand = reject;
  });
  try {
    const guest = attach(manager, "browser:ordered", 801);
    await manager.setColorSchemeFromRenderer("browser:ordered", "light", WINDOW_ID);
    guest.onSendCommand = async (method) => {
      if (method !== "Emulation.setEmulatedMedia") return;
      guest.onSendCommand = undefined;
      commandStarted();
      await pending;
    };
    const failing = manager.setColorSchemeFromRenderer("browser:ordered", "dark", WINDOW_ID);
    const rejected = assert.rejects(failing, /emulation rejected/);
    await started;
    const next = manager.setColorSchemeFromRenderer("browser:ordered", null, WINDOW_ID);
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(colorCommands(801).at(-1)?.params, buildColorSchemeMediaParams("dark"));
    rejectCommand(new Error("emulation rejected"));
    await rejected;
    await next;
    assert.deepEqual(
      colorCommands(801)
        .slice(-2)
        .map((command) => command.params),
      [buildColorSchemeMediaParams("light"), buildColorSchemeMediaParams(null)],
    );
    attach(manager, "browser:ordered", 802);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(colorCommands(802).length, 0, "the accepted System choice survives recreation");
  } finally {
    manager.disposeAll();
  }
});

test("failure rollback restores the accepted scheme on a guest recreated during the request", async () => {
  sent.length = 0;
  const manager = createManager();
  let rejectCommand!: (error: Error) => void;
  let commandStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    commandStarted = resolve;
  });
  const pending = new Promise<void>((_resolve, reject) => {
    rejectCommand = reject;
  });
  try {
    const guest = attach(manager, "browser:recreated", 901);
    await manager.setColorSchemeFromRenderer("browser:recreated", "light", WINDOW_ID);
    guest.onSendCommand = async (method) => {
      if (method !== "Emulation.setEmulatedMedia") return;
      guest.onSendCommand = undefined;
      commandStarted();
      await pending;
    };
    const rejected = assert.rejects(
      manager.setColorSchemeFromRenderer("browser:recreated", "dark", WINDOW_ID),
      /emulation rejected/,
    );
    await started;
    attach(manager, "browser:recreated", 902);
    await new Promise((resolve) => setImmediate(resolve));
    rejectCommand(new Error("emulation rejected"));
    await rejected;
    assert.deepEqual(colorCommands(902).at(-1)?.params, buildColorSchemeMediaParams("light"));
  } finally {
    manager.disposeAll();
  }
});
