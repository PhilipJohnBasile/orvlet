// Run with: pnpm exec tsx --test tests/scheduled-catch-up-row1745.test.ts
// Scheduled task catch-up after sleep or quit (specs/scheduled-tasks.md, "Missed runs and the
// catch-up policy" and "Catch-up notification"): one catch-up run for the most recent missed time
// within seven days, older ones discarded, and a notification that the catch-up run started.
// Electron is the external boundary: a recording stand-in for Notification and BrowserWindow.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { runInNewContext } from "node:vm";
import test from "node:test";
import ts from "typescript";

interface ShownNotification {
  options: { title: string; body: string; silent?: boolean };
  shown: number;
}
const electron = { focused: false, notifications: [] as ShownNotification[] };
(globalThis as { __catchUpElectron?: typeof electron }).__catchUpElectron = electron;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      const source = [
        "const s = globalThis.__catchUpElectron;",
        "const noop = () => undefined;",
        "export class Notification {",
        "  static isSupported() { return true; }",
        "  constructor(options) { this.record = { options, shown: 0 }; s.notifications.push(this.record); }",
        "  on() { return this; } once() { return this; }",
        "  show() { this.record.shown += 1; }",
        "}",
        "const window = { id: 7, isDestroyed: () => false, isFocused: () => s.focused, isVisible: () => true, isMinimized: () => false };",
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

const { CATCH_UP_WINDOW_MS, decideMissedAutomationRun } = await import("../packages/services/src/session/automationCatchUp.ts");
const { catchUpRunNotificationContent, CATCH_UP_NOTIFICATION_TITLE } = await import(
  "../packages/shared/src/automation-catch-up-notification.ts"
);
const { DEFAULT_NOTIFICATION_PREFERENCES } = await import("../packages/shared/src/notification-preferences.ts");
const { HostMessageTypes } = await import("../packages/shared/src/index.ts");
const { showCatchUpRunNotification, setDesktopNotificationPreferences, setDesktopNotificationAppLock } = await import(
  "../packages/desktop/src/main/desktopNotifications.ts"
);

const DAY = 24 * 60 * 60_000;
const now = new Date(2026, 9, 24, 12, 0).getTime();
const automation = (fields: Record<string, unknown>) => ({
  dispatchAttempts: 0,
  catchUpPolicy: "run-once" as const,
  cronExpr: "0 9 * * *",
  scheduleRule: undefined,
  recurring: true,
  maxRuns: undefined,
  ...fields,
});

test("the window is seven days", () => {
  assert.equal(CATCH_UP_WINDOW_MS, 7 * DAY);
});

test("a daily task asleep for ten days gets one catch-up run for its most recent missed time", () => {
  const decision = decideMissedAutomationRun(automation({ nextRunAt: now - 10 * DAY }) as never, now);
  assert.deepEqual(decision, { kind: "catch-up", scheduledAt: new Date(2026, 9, 24, 9, 0).getTime() });
});

test("a monthly task whose only missed time is older than seven days is discarded, not run", () => {
  const missed = new Date(2026, 9, 1, 9, 0).getTime();
  const decision = decideMissedAutomationRun(automation({ cronExpr: "0 9 1 * *", nextRunAt: missed }) as never, now);
  assert.equal(decision.kind, "skip");
  assert.ok(decision.kind === "skip");
  assert.equal(decision.expired, true);
  assert.equal(decision.finalize, false);
  assert.equal(decision.markMissed, false);
  assert.equal(decision.scheduledAt, missed);
  assert.equal(decision.nextRunAt, new Date(2026, 10, 1, 9, 0).getTime(), "the next run is computed from now");
});

test("a one-shot task: within seven days it runs once; older it is completed without running", () => {
  const recent = decideMissedAutomationRun(automation({ recurring: false, maxRuns: 1, nextRunAt: now - 6 * DAY, cronExpr: "0 12 18 10 *" }) as never, now);
  assert.equal(recent.kind, "catch-up");
  const old = decideMissedAutomationRun(automation({ recurring: false, maxRuns: 1, nextRunAt: now - 8 * DAY, cronExpr: "0 12 16 10 *" }) as never, now);
  assert.ok(old.kind === "skip");
  assert.equal(old.expired, true);
  assert.equal(old.finalize, true);
  assert.equal(old.nextRunAt, null);
});

test("skip and ask are unchanged by the window", () => {
  const skip = decideMissedAutomationRun(automation({ catchUpPolicy: "skip", nextRunAt: now - 2 * DAY }) as never, now);
  assert.ok(skip.kind === "skip");
  assert.equal(skip.expired, undefined);
  const late = decideMissedAutomationRun(automation({ nextRunAt: now - 60_000 }) as never, now);
  assert.equal(late.kind, "dispatch", "a run within the 5-minute grace is just late");
});

test("the notification text names the task and the missed time", () => {
  const content = catchUpRunNotificationContent({ title: "Morning report", scheduledAt: 0 }, () => "Oct 24, 2026, 9:00 AM");
  assert.deepEqual(content, {
    title: CATCH_UP_NOTIFICATION_TITLE,
    body: '"Morning report" missed its run at Oct 24, 2026, 9:00 AM. Orvlet started one catch-up run.',
  });
  const long = catchUpRunNotificationContent({ title: "x".repeat(300), scheduledAt: 0 }, () => "t");
  assert.ok(long.body.length < 200);
  assert.match(catchUpRunNotificationContent({ title: "  ", scheduledAt: 0 }, () => "t").body, /^"A scheduled task"/u);
});

test("Main relays the scheduler's catch-up message to its handler", async () => {
  const listeners = new Map<string, (message: unknown) => void>();
  const child = {
    pid: 1745,
    on(event: string, listener: (message: unknown) => void) { listeners.set(event, listener); },
    once(event: string, listener: () => void) { listeners.set(event, listener as never); },
    postMessage() {},
    kill() {},
  };
  const source = await readFile(new URL("../packages/desktop/src/main/desktopCronScheduler.ts", import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const exports: Record<string, unknown> = {};
  runInNewContext(compiled, {
    exports,
    require(name: string) {
      if (name === "electron") return { utilityProcess: { fork: () => child } };
      if (name === "@orvlet/shared") return { HostMessageTypes };
      if (name === "./desktopRuntimeEnv.js") return { buildHostProcessEnv: () => ({}), schedulerModulePath: "/scheduler.js" };
      if (name === "./appleData/appleDataMain.js") return { appleDataHelperCandidatePath: () => null };
      if (name === "./automationWebhookSecretRelay.js") {
        return {
          createAutomationWebhookSecretRelay: () => ({ request() {}, handle() {}, dispose() {} }),
          createAutomationLinearIssuesRelay: () => ({ request() {}, handle() {}, dispose() {} }),
        };
      }
      throw new Error(`Unexpected dependency: ${name}`);
    },
    setTimeout,
    clearTimeout,
  });
  const started: unknown[] = [];
  (exports.spawnCronScheduler as (deps: Record<string, unknown>) => unknown)({
    hostProcessLocalEnv: {},
    logger: { info() {}, warn() {}, error() {} },
    resolveDispatchHost: () => null,
    onCatchUpStarted: (run: unknown) => started.push(run),
  });
  listeners.get("message")?.({ type: "scheduler-catch-up-started", automationId: "a1", title: "Morning report", scheduledAt: 123 });
  listeners.get("message")?.({ type: "scheduler-catch-up-started", automationId: "a2", scheduledAt: "bad" });
  assert.deepEqual(JSON.parse(JSON.stringify(started)), [{ automationId: "a1", title: "Morning report", scheduledAt: 123 }]);
});

test("the catch-up notification follows the Task finished level and the app lock", () => {
  const logger = { info: () => undefined, warn: () => undefined };
  const run = { automationId: "a1", title: "Morning report", scheduledAt: new Date(2026, 9, 24, 9, 0).getTime() };
  electron.focused = false;
  setDesktopNotificationPreferences(undefined);
  const before = electron.notifications.length;
  assert.equal(showCatchUpRunNotification(run, logger), true);
  const shown = electron.notifications.at(-1)!;
  assert.equal(electron.notifications.length, before + 1);
  assert.equal(shown.shown, 1);
  assert.equal(shown.options.title, "Catch-up run started");
  assert.match(shown.options.body, /^"Morning report" missed its run at Oct 24, 2026, 9:00\sAM\. Orvlet started one catch-up run\.$/u);

  // Default level is "only in the background": nothing while a window is focused.
  electron.focused = true;
  assert.equal(showCatchUpRunNotification(run, logger), false);
  setDesktopNotificationPreferences({
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    levels: { ...DEFAULT_NOTIFICATION_PREFERENCES.levels, taskFinished: "always" },
  });
  assert.equal(showCatchUpRunNotification(run, logger), true);
  setDesktopNotificationPreferences({
    ...DEFAULT_NOTIFICATION_PREFERENCES,
    levels: { ...DEFAULT_NOTIFICATION_PREFERENCES.levels, taskFinished: "never" },
  });
  electron.focused = false;
  assert.equal(showCatchUpRunNotification(run, logger), false);

  setDesktopNotificationPreferences(undefined);
  setDesktopNotificationAppLock({ isLocked: () => true, requestUnlock: () => undefined });
  assert.equal(showCatchUpRunNotification(run, logger), false, "nothing while the app is locked");
  setDesktopNotificationAppLock(null);
});
