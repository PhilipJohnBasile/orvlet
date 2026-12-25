// Run with desktop-restart-warning-test.mjs through the app lane. This process owns one disposable
// Electron window. Use the real macOS dialog with production confirmation and cancellation logic.
import assert from "node:assert/strict";
import { app, BrowserWindow, dialog } from "electron";
import { confirmStalledRestart, restartAfterMainError } from "../../packages/desktop/src/main/desktopMainProcessErrors.ts";

app.disableHardwareAcceleration();
app.setActivationPolicy("accessory");
app.on("window-all-closed", () => {});
async function checkSheet(minimized) {
  const win = new BrowserWindow({
    title: "Isolated Orvlet restart test", width: 640, height: 380, show: false,
    opacity: 0, webPreferences: { sandbox: true, contextIsolation: true },
  });
  await win.loadURL("about:blank");
  assert.equal(win.isVisible(), false);
  if (minimized) {
    win.showInactive();
    const settled = new Promise((resolve) => win.once("minimize", resolve));
    win.minimize();
    await settled;
    assert.ok(win.isMinimized(), "the sheet test must start with a minimized parent");
  }
  const cleanup = Promise.withResolvers();
  const dismissal = Promise.withResolvers();
  const launches = [];
  const started = Date.now();
  let opened;
  let dismissed;
  const timeout = setTimeout(() => {
    console.error("The native restart warning did not settle");
    app.exit(1);
  }, 10_000);
  await restartAfterMainError({
    prepareQuit: () => cleanup.promise,
    confirmForce: (signal) => confirmStalledRestart([win], signal, async (parent, prompt) => {
      assert.equal(parent, win);
      assert.ok(win.isVisible(), "the hidden main window is available for the sheet");
      assert.equal(win.isMinimized(), false, "the restart sheet has a restored parent");
      opened = Date.now();
      setTimeout(() => cleanup.resolve(), 400);
      const result = await dialog.showMessageBox(parent, prompt);
      dismissed = Date.now();
      dismissal.resolve({ response: result.response, aborted: signal.aborted });
      return result;
    }),
    relaunch: (force) => launches.push(force),
  }, 100);
  const observed = await dismissal.promise;
  assert.deepEqual(observed, { response: 0, aborted: true });
  assert.ok(dismissed - opened >= 380);
  assert.deepEqual(launches, [false]);
  console.log(JSON.stringify({ platform: process.platform, electron: process.versions.electron,
    actualMacSheet: true, initiallyHidden: !minimized, initiallyMinimized: minimized, warningAfterMs: opened - started, sheetMs: dismissed - opened, ...observed,
    launches, simulatedCleanup: true, simulatedRelaunch: true }));
  clearTimeout(timeout);
  win.destroy();
}

app.whenReady().then(async () => {
  await checkSheet(false);
  await checkSheet(true);
  app.exit(0);
}).catch((error) => {
  console.error(error);
  app.exit(1);
});
