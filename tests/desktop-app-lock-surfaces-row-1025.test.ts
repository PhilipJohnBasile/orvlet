// Run with: pnpm exec tsx --test tests/desktop-app-lock-surfaces-row-1025.test.ts
// The app lock's surfaces outside windows (specs/desktop-app-lock-v153-row-1025.md, "Surfaces outside
// windows"): while locked a task notification names no task and offers no button or reply, a button or
// reply used while locked relays nothing and asks for Touch ID, and the Dock menu, the menu bar extra
// and the BLE buddy carry no task title. Electron is the external boundary: a recording stand-in for
// Notification, BrowserWindow and app; the notification module itself is the real one.
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

interface ShownNotification {
  options: { title: string; body: string; actions?: unknown[]; hasReply?: boolean };
  shown: number;
  handlers: Map<string, (...args: unknown[]) => void>;
}
interface ElectronStandIn {
  notifications: ShownNotification[];
  sent: Array<{ channel: string; payload: unknown }>;
}
const electron: ElectronStandIn = { notifications: [], sent: [] };
(globalThis as { __appLockElectron?: ElectronStandIn }).__appLockElectron = electron;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      const source = [
        "const s = globalThis.__appLockElectron;",
        "const noop = () => undefined;",
        "export class Notification {",
        "  static isSupported() { return true; }",
        "  constructor(options) { this.record = { options, shown: 0, handlers: new Map() }; s.notifications.push(this.record); }",
        "  on(event, handler) { this.record.handlers.set(event, handler); return this; }",
        "  once(event, handler) { this.record.handlers.set(event, handler); return this; }",
        "  show() { this.record.shown += 1; }",
        "}",
        "const webContents = { send: (channel, payload) => s.sent.push({ channel, payload }), isDestroyed: () => false };",
        "const window = { id: 7, webContents, isDestroyed: () => false, isFocused: () => false, isMinimized: () => false, isVisible: () => false, restore: noop, show: noop, focus: noop };",
        "export class BrowserWindow {",
        "  static getAllWindows() { return [window]; }",
        "  static fromWebContents() { return window; }",
        "  static fromId() { return window; }",
        "}",
        "export const app = { dock: { bounce: noop, show: noop }, show: noop, focus: noop };",
        "export default { Notification, BrowserWindow, app };",
      ].join("\n");
      return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});

const { PlatformChannels } = await import("../packages/shared/src/channels.ts");
const notifications = await import("../packages/desktop/src/main/desktopNotifications.ts");
const surfaces = await import("../packages/desktop/src/main/desktopAppLockSurfaces.ts");

const logs: string[] = [];
const record = (...args: unknown[]) =>
  logs.push(args.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg))).join(" "));
const logger = { info: record, warn: record };
let locked = false;
let unlockRequests = 0;
notifications.setDesktopNotificationAppLock({
  isLocked: () => locked,
  requestUnlock: () => {
    unlockRequests += 1;
  },
});
notifications.setDesktopNotificationPreferences(undefined);

let counter = 0;
function raise(status: "completed" | "permission_request", actions: { approve?: boolean; deny?: boolean; reply?: boolean }) {
  counter += 1;
  const taskId = `task-lock-${counter}`;
  const shown = notifications.dispatchTaskNotification({
    event: { sender: { send: () => undefined, isDestroyed: () => false } } as never,
    payload: {
      taskId,
      status,
      ...(status === "permission_request" ? { requestId: `request-${counter}` } : {}),
      title: "Approval needed: Deploy the payroll service",
      body: "rm -rf ./build && ./deploy --token=private",
      actions,
    },
    logger,
  });
  assert.equal(shown, true);
  return { taskId, record: electron.notifications.at(-1)! };
}

const relayedActions = () => electron.sent.filter((entry) => entry.channel === PlatformChannels.TaskNotificationAction);

test("pure decisions: locked content, refused actions, empty menus and a buddy status without a title", () => {
  const content = { title: "Task finished: Secret plan", body: "git push", actions: { approve: true } };
  assert.deepEqual(surfaces.taskNotificationContentForLock(content, false), content);
  assert.deepEqual(surfaces.taskNotificationContentForLock(content, true), {
    title: "Orvlet",
    body: "A task needs your attention. Unlock Orvlet to see it.",
  });
  assert.deepEqual(surfaces.engineRequestNotificationForLock({ title: "“ci” wants to use a tool", body: "Use “deploy”?" }, true), {
    title: "Orvlet",
    body: "A request is waiting in Orvlet.",
  });
  assert.equal(surfaces.notificationActionDecisionForLock(true), "refuse");
  assert.equal(surfaces.notificationActionDecisionForLock(false), "relay");
  const summary = {
    waiting: [{ taskId: "a", title: "Secret plan", windowId: 1 }],
    running: [{ taskId: "b", title: "Payroll", windowId: 1 }],
    unread: [],
    recent: [{ taskId: "c", title: "Notes", windowId: 2 }],
  };
  assert.deepEqual(surfaces.taskMenuSummaryForLock(summary, false), summary);
  assert.deepEqual(surfaces.taskMenuSummaryForLock(summary, true), { waiting: [], running: [], unread: [], recent: [] });
  const buddy = {
    mood: "waiting" as const,
    running: 1,
    needsYou: 2,
    failed: 0,
    focus: { taskId: "a", workspacePath: "/tmp/project", title: "Secret plan", status: "needs-you" as const },
    focusWindowId: 1,
    reply: { taskId: "b", title: "Payroll", text: "The salaries are…", at: 1 },
    replyWindowId: 1,
  };
  const lockedBuddy = surfaces.companionSummaryForLock(buddy, true);
  assert.deepEqual(lockedBuddy, { mood: "waiting", running: 1, needsYou: 2, failed: 0 });
  assert.equal(JSON.stringify(lockedBuddy).includes("Secret"), false);
  assert.equal(surfaces.companionSummaryForLock(buddy, false), buddy);
});

test("a notification raised while locked names no task and offers no button or reply", () => {
  locked = true;
  const { record } = raise("permission_request", { approve: true, deny: true, reply: true });
  assert.equal(record.options.title, "Orvlet");
  assert.equal(record.options.body, "A task needs your attention. Unlock Orvlet to see it.");
  assert.equal(record.options.actions, undefined);
  assert.equal(record.options.hasReply, undefined);
  assert.equal(JSON.stringify(record.options).includes("payroll"), false);
  assert.equal(JSON.stringify(record.options).includes("token"), false);
  locked = false;
});

test("a button or reply used after the lock engaged relays nothing and asks for Touch ID", () => {
  locked = false;
  const approval = raise("permission_request", { approve: true, deny: true });
  const reply = raise("completed", { reply: true });
  if (process.platform === "darwin") {
    assert.equal(approval.record.options.actions?.length, 2, "unlocked approvals keep their buttons");
    assert.equal(reply.record.options.hasReply, true);
  }
  const relayedBefore = relayedActions().length;
  const unlockBefore = unlockRequests;
  locked = true;
  approval.record.handlers.get("action")?.({ actionIndex: 0 });
  reply.record.handlers.get("reply")?.({ reply: "ship it" });
  if (process.platform === "darwin") {
    assert.equal(relayedActions().length, relayedBefore, "nothing reaches the task while locked");
    assert.equal(unlockRequests - unlockBefore, 2, "each refused action asks for Touch ID");
    assert.ok(logs.some((line) => line.includes("ignored while Orvlet is locked")));
  }
  locked = false;
});

test("unlocked, the same button relays to the window (control)", async () => {
  if (process.platform !== "darwin") return;
  locked = false;
  const approval = raise("permission_request", { approve: true, deny: true });
  const before = relayedActions().length;
  approval.record.handlers.get("action")?.({ actionIndex: 0 });
  const relayed = relayedActions();
  assert.equal(relayed.length, before + 1);
  const payload = relayed.at(-1)!.payload as { actionId: string; action: string; taskId: string };
  assert.equal(payload.action, "approve");
  assert.equal(payload.taskId, approval.taskId);
  // Answer it so the 20 s fallback timer does not keep the test alive.
  notifications.handleTaskNotificationActionResult(
    { sender: {} } as never,
    { actionId: payload.actionId, outcome: "done" },
    logger,
  );
});

test("a click while locked asks for Touch ID and still selects the task behind the lock", () => {
  locked = false;
  const { taskId, record } = raise("completed", {});
  locked = true;
  const before = unlockRequests;
  record.handlers.get("click")?.();
  assert.equal(unlockRequests - before, 1);
  const click = electron.sent.filter((entry) => entry.channel === PlatformChannels.TaskNotificationClick).at(-1);
  assert.equal(click?.payload, taskId);
  locked = false;
});

test("a quick-chat reply relayed while locked is refused as stale and sends nothing", async () => {
  locked = true;
  const before = relayedActions().length;
  const outcome = await notifications.relayTaskNotificationAction(
    { id: 7, isDestroyed: () => false } as never,
    { taskId: "task-quick", action: "reply", text: "private reply" },
    logger,
  );
  assert.equal(outcome, "stale");
  assert.equal(relayedActions().length, before);
  assert.equal(logs.some((line) => line.includes("private reply")), false, "the reply text is never logged");
  locked = false;
});
