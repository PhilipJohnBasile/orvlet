// Electron main for the approval focus guard acceptance (scripts/verify-approval-focus-guard-electron.mjs,
// specs/tool-approvals.md "Keyboard arming after focus changes"). Loads the production permission
// panel in a real sandboxed Chromium renderer, blocks all network, and sends native input events:
// - BLE-style open: the user is in another window when Orvlet is brought forward the way
//   showOrvlet + nextAttentionTask do (show, focus, open the waiting task). Enter and "1" sent at
//   once, ⇧⌘Y/keypad approve and an auto-repeating Enter must not answer; Enter after the delay must.
// - A request that appears while the user types in the composer: Enter at once is ignored.
// - A mouse click on a choice answers at once.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, Menu, session } from "electron";
import { APPROVAL_KEYBOARD_ARMING_DELAY_MS as ARMING_DELAY_MS } from "../../packages/ui/src/lib/approvalKeyboardArming.js";

const directory = process.env.ORVLET_APPROVAL_FOCUS_FIXTURE_DIR!;
app.setPath("userData", join(directory, "userData"));
app.disableHardwareAcceleration();
let orvlet: BrowserWindow;
let other: BrowserWindow;
let externalRequests = 0;
const errors: string[] = [];
const steps: Array<Record<string, unknown>> = [];
const timer = setTimeout(() => {
  console.error("Approval focus guard fixture timed out");
  app.exit(1);
}, 90_000);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const evaluate = <T = unknown>(expression: string) =>
  orvlet.webContents.executeJavaScript(expression) as Promise<T>;
async function poll(expression: string, timeoutMs = 10_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (await evaluate(expression)) return;
    await sleep(10);
  }
  throw new Error(`Timed out: ${expression}`);
}
async function waitFor(check: () => boolean, label: string, timeoutMs = 5_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error(`Timed out: ${label}`);
}
const answers = () =>
  evaluate<Array<{ requestId: string; optionId: string }>>("window.__approvalFixture.answers.slice()");
const keysState = () => evaluate<string | null>("window.__approvalFixture.keysState()");

function pressEnter(autoRepeat = false) {
  const modifiers = autoRepeat ? (["isAutoRepeat"] as const) : ([] as const);
  orvlet.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter", modifiers: [...modifiers] });
  orvlet.webContents.sendInputEvent({ type: "char", keyCode: "\r", modifiers: [...modifiers] });
}
function releaseEnter() {
  orvlet.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter" });
}
function tapEnter() {
  pressEnter();
  releaseEnter();
}
function tapDigit(digit: string) {
  orvlet.webContents.sendInputEvent({ type: "keyDown", keyCode: digit });
  orvlet.webContents.sendInputEvent({ type: "char", keyCode: digit });
  orvlet.webContents.sendInputEvent({ type: "keyUp", keyCode: digit });
}

async function bleStyleOpen() {
  // The user is typing in another window; a request is already waiting in Orvlet.
  other.focus();
  await waitFor(() => other.isFocused() && !orvlet.isFocused(), "other window focused");
  await evaluate("window.__approvalFixture.show('req-ble')");
  await poll("window.__approvalFixture.keysState() !== null");
  await sleep(ARMING_DELAY_MS + 400);
  const focusEventsBefore = await evaluate<number>("window.__approvalFixture.windowFocusEvents");

  // desktopBleBuddy "open" → showOrvlet (show + focus) and nextAttentionTask (open the task, focus the panel).
  orvlet.show();
  orvlet.focus();
  await evaluate("window.__approvalFixture.openTaskForApproval()");
  await waitFor(() => orvlet.isFocused(), "Orvlet window focused");
  await poll(`window.__approvalFixture.windowFocusEvents > ${focusEventsBefore}`, 2_000);
  const activatedAt = Date.now();
  tapEnter();
  tapDigit("1");
  const shortcutConsumed = await evaluate<boolean>("window.__approvalFixture.shortcutApprove()");
  const keysSentAfterMs = Date.now() - activatedAt;
  await sleep(120);
  assert.deepEqual(await answers(), [], "Enter, 1 and ⇧⌘Y right after activation answer nothing");
  assert.equal(await keysState(), "paused");
  assert.equal(shortcutConsumed, true, "the shortcut is consumed, not reported as missing");
  assert.equal(await evaluate("window.__approvalFixture.activeIsOption()"), "allowOnce", "the panel has keyboard focus");

  // A key held across the change keeps auto-repeating past the delay; repeats never answer.
  pressEnter(true);
  await sleep(ARMING_DELAY_MS + 200);
  pressEnter(true);
  pressEnter(true);
  await sleep(120);
  assert.deepEqual(await answers(), [], "auto-repeat across the focus change never answers");
  releaseEnter();
  assert.equal(await keysState(), "armed");

  // A fresh Enter after the delay approves.
  tapEnter();
  await poll("window.__approvalFixture.answers.length === 1", 2_000);
  assert.deepEqual(await answers(), [{ requestId: "req-ble", optionId: "once" }]);
  steps.push({
    scenario: "BLE-style open (show + focus + nextAttentionTask) while typing in another window",
    keysSentWithinMsOfActivation: keysSentAfterMs,
    ignoredBeforeDelay: ["Enter", "1", "⇧⌘Y / keypad approve", "auto-repeat Enter before and after the delay"],
    answeredAfterDelay: "Enter → Allow once",
  });
}

async function requestWhileTypingInComposer() {
  await evaluate("document.querySelector('[data-testid=v4-composer-input]').focus()");
  await sleep(ARMING_DELAY_MS + 200);
  await evaluate("window.__approvalFixture.show('req-typing')");
  await poll("window.__approvalFixture.activeIsOption() === 'allowOnce'", 2_000);
  const shownAt = Date.now();
  tapEnter();
  const sentAfterMs = Date.now() - shownAt;
  await sleep(120);
  assert.equal((await answers()).length, 1, "Enter right after the panel took focus answers nothing");
  await sleep(ARMING_DELAY_MS + 100);
  tapEnter();
  await poll("window.__approvalFixture.answers.length === 2", 2_000);
  assert.deepEqual((await answers())[1], { requestId: "req-typing", optionId: "once" });
  steps.push({
    scenario: "request appears while the user types in the composer",
    enterSentWithinMsOfFocus: sentAfterMs,
    answeredAfterDelay: "Enter → Allow once",
  });
}

async function clickIsImmediate() {
  await evaluate("window.__approvalFixture.show('req-click')");
  await poll("window.__approvalFixture.activeIsOption() === 'allowOnce'", 2_000);
  assert.equal(await keysState(), "paused");
  const rect = await evaluate<{ x: number; y: number }>(
    "(() => { const r = document.querySelector('[data-permission-option-kind=rejectOnce]').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()",
  );
  const shownAt = Date.now();
  // First click selects Deny, second click answers with it (the panel's own click rule).
  for (let index = 0; index < 2; index += 1) {
    orvlet.webContents.sendInputEvent({ type: "mouseDown", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
    orvlet.webContents.sendInputEvent({ type: "mouseUp", x: rect.x, y: rect.y, button: "left", clickCount: 1 });
    await sleep(30);
  }
  await poll("window.__approvalFixture.answers.length === 3", 1_000);
  const answeredAfterMs = Date.now() - shownAt;
  assert.ok(answeredAfterMs < ARMING_DELAY_MS, `the click answered within ${answeredAfterMs} ms`);
  assert.deepEqual((await answers())[2], { requestId: "req-click", optionId: "deny" });
  steps.push({ scenario: "mouse click during the delay", answeredWithinMs: answeredAfterMs, answer: "Deny" });
}

async function run() {
  await app.whenReady();
  Menu.setApplicationMenu(null);
  session.defaultSession.webRequest.onBeforeRequest((details, done) => {
    const external = /^https?:|^wss?:/.test(details.url);
    if (external) externalRequests++;
    done({ cancel: external });
  });
  orvlet = new BrowserWindow({
    width: 900,
    height: 760,
    x: 40,
    y: 40,
    show: true,
    title: "Orvlet approval focus guard",
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  other = new BrowserWindow({
    width: 420,
    height: 300,
    x: 980,
    y: 40,
    show: true,
    title: "Another window",
    webPreferences: { contextIsolation: true, sandbox: true },
  });
  orvlet.webContents.on("console-message", (event) => {
    if (event.level === "error") {
      errors.push(event.message);
      console.error(event.message);
    }
  });
  await other.loadURL("data:text/html,<title>Another window</title><textarea autofocus></textarea>");
  await orvlet.loadFile(join(directory, "index.html"));
  await poll("document.querySelector('main[data-ready=true]') !== null && !!window.__approvalFixture");

  await bleStyleOpen();
  await requestWhileTypingInComposer();
  await clickIsImmediate();
  await writeFile(join(directory, "final.png"), (await orvlet.webContents.capturePage()).toPNG());

  assert.equal(externalRequests, 0);
  assert.deepEqual(errors, []);
  await writeFile(
    join(directory, "receipt.json"),
    JSON.stringify(
      {
        passed: true,
        electron: process.versions.electron,
        chromium: process.versions.chrome,
        platform: process.platform,
        armingDelayMs: ARMING_DELAY_MS,
        surface: "Production PermissionDialog in a sandboxed Chromium renderer; native key and mouse events via webContents.sendInputEvent",
        steps,
        externalRequests,
        limitations:
          "Synthetic request and a second Electron window standing in for another app; the BLE path is reproduced with the same window show/focus and open-task-for-approval event, not a real Bluetooth peripheral, packaged app or agent session.",
      },
      null,
      2,
    ),
  );
}
run()
  .then(() => {
    clearTimeout(timer);
    app.exit(0);
  })
  .catch((error) => {
    clearTimeout(timer);
    console.error(error);
    app.exit(1);
  });
