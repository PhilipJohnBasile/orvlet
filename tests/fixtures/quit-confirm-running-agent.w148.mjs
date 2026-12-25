// W148: confirm before closing the last window while an agent turn runs (specs/desktop-windows.md
// §5). A real source-Electron run on a disposable profile with a scripted loopback model:
//   1. start a slow turn, close the last window, the prompt names the running task; Cancel keeps
//      the window;
//   2. finish the turn, close again, no prompt and the window hides;
//   3. a second launch with Settings → General "Ask before closing while tasks run" off closes
//      during a running turn without a prompt.
// The native dialog is answered by an injected showMessageBoxSync that records its options (the
// real close event, running Host turn and setting are exercised); its text is asserted below.
// Run: lane.sh app w148 -- timeout 1200 node --import tsx tests/fixtures/quit-confirm-running-agent.w148.mjs
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runRealApp, waitFor } from "./trd-real-app-common.mjs";

const outRoot = process.env.ORVLET_TEST_OUT_DIR ?? join(process.env.HOME ?? "/tmp", "orvlet-w148-quit");
const summary = { feature: "confirm-close-while-agent-running", runs: [], passed: false };

function gatedTurn() {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  return { script: [{ text: ["Working on the fixture task"], gate }], release: () => release() };
}

async function stubClosePrompt(app) {
  await app.evaluate(({ dialog }) => {
    globalThis.__closePromptOptions = [];
    dialog.showMessageBoxSync = (...args) => {
      const options = args.length === 1 ? args[0] : args[1];
      globalThis.__closePromptOptions.push({
        type: options.type,
        buttons: options.buttons,
        defaultId: options.defaultId,
        cancelId: options.cancelId,
        title: options.title,
        message: options.message,
        detail: options.detail,
      });
      return options.cancelId ?? 1;
    };
  });
}

async function closeMainWindow(app) {
  await app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]?.close();
  });
}

async function mainWindowVisible(app) {
  return app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.isVisible() ?? false);
}

async function readPrompts(app) {
  return app.evaluate(() => globalThis.__closePromptOptions ?? []);
}

// Run 1: the prompt, Cancel, then a close after the turn.
const first = gatedTurn();
process.env.ORVLET_TEST_OUT_DIR = join(outRoot, "prompt-on");
await runRealApp({
  name: "quit-confirm-running-agent-on",
  scope: "Source Electron app, disposable profile, scripted loopback model: close prompt during a running turn",
  script: first.script,
  async run({ page, app, check, shot, report }) {
    await stubClosePrompt(app);
    await page.getByTestId("v4-composer-input").fill("Run the slow fixture task");
    await page.getByTestId("v4-composer-send").click();
    await page.getByTestId("v4-stop").waitFor({ timeout: 60_000 });
    // Wait for the Host's running report to reach Main before closing; the renderer's stop control
    // appears before the Host prompt RPC has necessarily been counted.
    const activity = await waitFor(
      async () => {
        const value = await page.evaluate(() => window.orvlet.getDesktopSessionActivity());
        return value?.runningAgentSessionCount > 0 ? value : false;
      },
      "Main reports the running agent session",
      30_000,
    );
    report.activityBeforeClose = activity;
    report.windowsBeforeClose = await app.evaluate(({ BrowserWindow }) =>
      BrowserWindow.getAllWindows().map((win) => ({
        visible: win.isVisible(),
        destroyed: win.isDestroyed(),
        title: win.getTitle(),
      })),
    );

    await closeMainWindow(app);
    const prompts = await readPrompts(app);
    assert.equal(prompts.length, 1, "closing the last window during a turn asks");
    const prompt = prompts[0];
    report.closePrompt = prompt;
    assert.equal(prompt.message, "Close this window?", JSON.stringify(prompt));
    assert.match(String(prompt.detail), /^Running: "[^"]+"/u, String(prompt.detail));
    assert.match(
      String(prompt.detail),
      /They keep running after the window closes\./u,
      String(prompt.detail),
    );
    assert.deepEqual(prompt.buttons, ["Close", "Cancel"]);
    assert.equal(await mainWindowVisible(app), true, "Cancel keeps the window visible");
    await shot("01-prompt-cancelled-window-kept");
    await check("Closing the last window during a turn asks, names the running task, and Cancel keeps the window", {
      detail: prompt.detail,
      buttons: prompt.buttons,
    });

    first.release();
    await page
      .getByTestId("v4-stop")
      .waitFor({ state: "hidden", timeout: 60_000 })
      .catch(() => undefined);
    await waitFor(
      async () => {
        const value = await page.evaluate(() => window.orvlet.getDesktopSessionActivity());
        return value?.runningAgentSessionCount === 0;
      },
      "the running count returns to zero after the turn",
      30_000,
    );
    await page.waitForTimeout(500);
    await shot("02-turn-finished");

    await app.evaluate(() => {
      globalThis.__closePromptOptions = [];
    });
    await closeMainWindow(app);
    await page.waitForTimeout(500);
    const afterTurn = await readPrompts(app);
    assert.equal(afterTurn.length, 0, "no prompt after the turn finished");
    assert.equal(await mainWindowVisible(app), false, "the window hides after the turn");
    await check("After the turn ends, closing the last window does not ask and the window hides");
    summary.runs.push({ scenario: "prompt-on", closePrompt: prompt, passed: true });
  },
});

// Run 2: the setting turns the prompt off.
const second = gatedTurn();
process.env.ORVLET_TEST_OUT_DIR = join(outRoot, "setting-off");
await runRealApp({
  name: "quit-confirm-running-agent-off",
  scope: "Source Electron app, disposable profile, scripted loopback model: confirmation setting off",
  script: second.script,
  settings: { confirmQuitWhileRunning: false },
  async run({ page, app, check, shot, report }) {
    await stubClosePrompt(app);
    await page.getByTestId("v4-composer-input").fill("Run the slow fixture task with the setting off");
    await page.getByTestId("v4-composer-send").click();
    await page.getByTestId("v4-stop").waitFor({ timeout: 60_000 });
    await waitFor(
      async () => {
        const value = await page.evaluate(() => window.orvlet.getDesktopSessionActivity());
        return value?.runningAgentSessionCount > 0;
      },
      "Main reports the running agent session with the setting off",
      30_000,
    );
    await shot("01-running-turn-before-close");

    await closeMainWindow(app);
    await page.waitForTimeout(500);
    const prompts = await readPrompts(app);
    assert.equal(prompts.length, 0, "the setting turns the close prompt off");
    assert.equal(await mainWindowVisible(app), false, "the window hides without a prompt");
    report.settingOffPrompts = prompts;
    await check("Settings → General → Ask before closing while tasks run off closes during a running turn without a prompt");
    summary.runs.push({ scenario: "setting-off", prompts: prompts.length, passed: true });
    second.release();
  },
});

summary.passed = true;
await mkdir(outRoot, { recursive: true });
await writeFile(join(outRoot, "summary.json"), JSON.stringify(summary, null, 2));
console.log("[quit-confirm-running-agent] PASSED");
