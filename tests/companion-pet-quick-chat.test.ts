// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/companion-pet-quick-chat.test.ts
// Companion quick chat: target freshness and validation in Main, plus the overlay's real form path.
import { testDom } from "../packages/ui/test/domGlobals.js";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type { BrowserWindow, BrowserWindowConstructorOptions } from "electron";
import {
  COMPANION_QUICK_CHAT_MAX_CHARS,
  buildCompanionReport,
  companionQuickChatRequestSchema,
  type CompanionPetState,
  type CompanionQuickChatRequest,
} from "../packages/shared/src/companion-pet.ts";
import type { ConversationSnapshot } from "../packages/shared/src/orvlet-protocol-v4/index.js";
import { createCompanionPetOverlay } from "../packages/desktop/src/main/companionPetOverlay.ts";
import { CompanionPetOverlay } from "../packages/ui/src/companion/CompanionPetOverlay.tsx";
import { decideNotificationAction } from "../packages/ui/src/lib/notificationActions.ts";
import { PlatformChannels } from "../packages/shared/src/channels.ts";

const NOW = 1_000_000_000;
const notificationElectron = {
  sent: [] as Array<{ channel: string; payload: unknown }>,
  window: null as unknown,
};
(
  globalThis as { __companionQuickChatElectron?: typeof notificationElectron }
).__companionQuickChatElectron = notificationElectron;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier !== "electron") return nextResolve(specifier, context);
    const source = [
      "const state = globalThis.__companionQuickChatElectron;",
      "const window = state.window;",
      "export class BrowserWindow { static fromWebContents() { return window; } static fromId() { return window; } }",
      "export class Notification { static isSupported() { return true; } }",
      "export const app = { dock: { show() {} }, show() {}, focus() {} };",
      "export default { BrowserWindow, Notification, app };",
    ].join("\n");
    return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
  },
});

function fakeWindows() {
  const created: Array<{ options: BrowserWindowConstructorOptions; shown: number }> = [];
  const createWindow = (options: BrowserWindowConstructorOptions) => {
    const record = { options, shown: 0 };
    created.push(record);
    const handlers = new Map<string, () => void>();
    return {
      setVisibleOnAllWorkspaces: () => undefined,
      setAlwaysOnTop: () => undefined,
      setContentProtection: () => undefined,
      on: (event: string, handler: () => void) => handlers.set(event, handler),
      isDestroyed: () => false,
      destroy: () => handlers.get("closed")?.(),
      showInactive: () => (record.shown += 1),
      webContents: {
        id: created.length,
        send: () => undefined,
        once: (_event: string, handler: () => void) => handler(),
      },
    } as unknown as BrowserWindow;
  };
  return { created, createWindow };
}

test("quick-chat messages are trimmed, bounded, non-empty and strict", () => {
  assert.deepEqual(
    companionQuickChatRequestSchema.parse({
      taskId: "task-1",
      replyAt: NOW,
      text: "  Check the test.  ",
    }),
    { taskId: "task-1", replyAt: NOW, text: "Check the test." },
  );
  assert.equal(
    companionQuickChatRequestSchema.safeParse({
      taskId: "task-1",
      replyAt: NOW,
      text: "x".repeat(COMPANION_QUICK_CHAT_MAX_CHARS + 1),
    }).success,
    false,
  );
  assert.equal(
    companionQuickChatRequestSchema.safeParse({ taskId: "task-1", replyAt: NOW, text: "   " })
      .success,
    false,
  );
  assert.equal(
    companionQuickChatRequestSchema.safeParse({
      taskId: "task-1",
      replyAt: NOW,
      text: "hello",
      extra: true,
    }).success,
    false,
  );
  assert.equal(
    companionQuickChatRequestSchema.safeParse({ taskId: "task-1", text: "hello" }).success,
    false,
    "quick chat must identify the displayed reply version",
  );
});

test("Main sends only to the still-visible recent reply and refuses stale or expired targets", async () => {
  const windows = fakeWindows();
  let now = NOW;
  const routed: Array<{ taskId: string; windowId: number | undefined; text: string }> = [];
  const overlay = createCompanionPetOverlay({
    createWindow: windows.createWindow,
    workArea: () => ({ x: 0, y: 0, width: 1000, height: 800 }),
    loadPage: () => undefined,
    preloadPath: "/preload.js",
    restrictNavigation: () => undefined,
    readCustomImage: async () => null,
    openTask: () => undefined,
    sendQuickChat: async (reply, windowId, text) => {
      routed.push({ taskId: reply.taskId, windowId, text });
      return "sent";
    },
    showOrvlet: () => undefined,
    now: () => now,
    logger: { info: () => undefined, warn: () => undefined },
  });
  await overlay.applySettings({ enabled: true });
  overlay.report(
    7,
    buildCompanionReport(
      [
        {
          taskId: "task-1",
          workspacePath: "/p",
          title: "Review PR",
          status: "done",
          lastActivityAt: NOW - 1000,
          lastReply: "The changes are ready.",
        },
      ],
      NOW,
    ),
  );
  assert.deepEqual(overlay.state().reply, { title: "Review PR", text: "The changes are ready." });
  assert.equal(overlay.state().replyTaskId, "task-1");
  assert.equal(overlay.state().replyAt, NOW - 1000);
  assert.equal(
    await overlay.sendQuickChat({
      taskId: "task-1",
      replyAt: NOW - 1000,
      text: "  Check the tests. ",
    }),
    "sent",
  );
  assert.deepEqual(routed, [{ taskId: "task-1", windowId: 7, text: "Check the tests." }]);
  assert.equal(
    await overlay.sendQuickChat({ taskId: "another-task", replyAt: NOW - 1000, text: "Do this" }),
    "stale",
  );
  assert.equal(routed.length, 1);
  overlay.report(
    7,
    buildCompanionReport(
      [
        {
          taskId: "task-1",
          workspacePath: "/p",
          title: "Review PR",
          status: "done",
          lastActivityAt: NOW - 500,
          lastReply: "I found one more detail.",
        },
      ],
      NOW,
    ),
  );
  assert.equal(
    await overlay.sendQuickChat({ taskId: "task-1", replyAt: NOW - 1000, text: "Do this" }),
    "stale",
    "a newer reply in the same task invalidates the displayed reply version",
  );
  assert.equal(routed.length, 1);
  now = NOW + 31 * 60 * 1000;
  assert.equal(
    await overlay.sendQuickChat({ taskId: "task-1", replyAt: NOW - 500, text: "Do this" }),
    "no-reply",
  );
  overlay.report(
    7,
    buildCompanionReport(
      [
        {
          taskId: "task-1",
          workspacePath: "/p",
          title: "Review PR",
          status: "done",
          lastActivityAt: NOW - 1000,
          lastReply: "The changes are ready.",
        },
      ],
      now,
    ),
  );
  assert.equal(
    overlay.state().reply,
    undefined,
    "the next reporter snapshot drops an expired reply",
  );
  assert.equal(routed.length, 1);
  overlay.dispose();
});

test("quick chat remains a plain task message and never resolves a pending approval", () => {
  const snapshot = {
    sessionId: "task-1",
    pendingInteractions: [
      {
        interactionId: "permission-1",
        payload: { kind: "permission", summary: "A command needs approval" },
      },
    ],
  } as unknown as ConversationSnapshot;
  assert.deepEqual(
    decideNotificationAction(
      {
        actionId: "companion-1",
        taskId: "task-1",
        action: "reply",
        text: "  Check one more file.  ",
      },
      snapshot,
    ),
    { kind: "sendText", text: "Check one more file." },
  );
});

test("Main relays through the task action result without logging message text", async () => {
  const notificationWindow = {
    id: 81,
    isDestroyed: () => false,
    isMinimized: () => false,
    restore: () => undefined,
    isVisible: () => true,
    show: () => undefined,
    focus: () => undefined,
    webContents: {
      send: (channel: string, payload: unknown) =>
        notificationElectron.sent.push({ channel, payload }),
    },
  };
  notificationElectron.window = notificationWindow;
  const { handleTaskNotificationActionResult, relayTaskNotificationAction } =
    await import("../packages/desktop/src/main/desktopNotifications.ts");
  const logged: unknown[][] = [];
  const logger = {
    info: (...args: unknown[]) => logged.push(args),
    warn: (...args: unknown[]) => logged.push(args),
  };
  const privateText = "private follow-up text";
  const donePromise = relayTaskNotificationAction(
    notificationWindow as unknown as BrowserWindow,
    { taskId: "task-3", action: "reply", text: privateText },
    logger,
  );
  const relayed = notificationElectron.sent.at(-1)?.payload as { actionId: string };
  assert.equal(notificationElectron.sent.at(-1)?.channel, PlatformChannels.TaskNotificationAction);
  assert.equal(JSON.stringify(logged).includes(privateText), false);
  handleTaskNotificationActionResult(
    { sender: notificationWindow.webContents } as never,
    { actionId: relayed.actionId, outcome: "done" },
    logger,
  );
  assert.equal(await donePromise, "done");

  const openPromise = relayTaskNotificationAction(
    notificationWindow as unknown as BrowserWindow,
    { taskId: "task-4", action: "reply", text: "keep this draft" },
    logger,
  );
  const openAction = notificationElectron.sent.at(-1)?.payload as { actionId: string };
  handleTaskNotificationActionResult(
    { sender: notificationWindow.webContents } as never,
    { actionId: openAction.actionId, outcome: "open" },
    logger,
  );
  assert.equal(await openPromise, "open");
  assert.deepEqual(notificationElectron.sent.at(-1), {
    channel: PlatformChannels.TaskNotificationClick,
    payload: "task-4",
  });
});

test("the overlay form submits its displayed task id and clears only after confirmed send", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const submitted: CompanionQuickChatRequest[] = [];
  const state: CompanionPetState = {
    pet: "orb",
    mood: "idle",
    label: "All quiet",
    canOpen: false,
    reply: { title: "Write docs", text: "I added the setup steps." },
    replyTaskId: "task-2",
    replyAt: NOW - 500,
  };
  try {
    await act(async () =>
      root.render(
        createElement(CompanionPetOverlay, {
          state,
          onActivate: () => undefined,
          onOpenReply: () => undefined,
          onSendQuickChat: async (request) => {
            submitted.push(request);
            return "sent";
          },
        }),
      ),
    );
    const field = container.querySelector<HTMLTextAreaElement>("#companion-pet-quick-chat");
    assert.ok(field, "the reply bubble includes an accessible quick-chat field");
    assert.equal(
      container.querySelector("label[for='companion-pet-quick-chat']")?.textContent?.trim(),
      "Message Write docs",
    );
    const setter = Object.getOwnPropertyDescriptor(
      testDom.window.HTMLTextAreaElement.prototype,
      "value",
    )?.set;
    setter?.call(field, "Can you add one example?");
    await act(async () =>
      field.dispatchEvent(new testDom.window.Event("input", { bubbles: true })),
    );
    const composingEnter = new testDom.window.KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      isComposing: true,
    });
    await act(async () => field.dispatchEvent(composingEnter));
    assert.equal(
      composingEnter.defaultPrevented,
      false,
      "Enter commits the active IME composition",
    );
    const form = field.closest("form");
    assert.ok(form);
    await act(async () =>
      form.dispatchEvent(new testDom.window.Event("submit", { bubbles: true, cancelable: true })),
    );
    assert.deepEqual(submitted, [
      { taskId: "task-2", replyAt: NOW - 500, text: "Can you add one example?" },
    ]);
    assert.equal(field.value, "", "the draft clears after the task reports command acceptance");
    assert.match(container.textContent ?? "", /Sent to Write docs/u);
  } finally {
    await act(async () => root.unmount());
  }
});
