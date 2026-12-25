// Disposable Electron fixture: only PIDs returned by this app's metrics may be signalled.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { app, BrowserWindow, dialog } from "electron";
import { createSettingService } from "../../packages/services/src/setting/settingService.js";
import { hardwareAccelerationEnabledAtStartup } from "../../packages/desktop/src/main/desktopEarlyChromiumHardwareAccelerationBootstrap.js";
import { installDesktopGpuCrashRecovery } from "../../packages/desktop/src/main/desktopGpuCrashRecovery.js";

const home = process.env.ORVLET_GPU_RECOVERY_FIXTURE_HOME;
assert.ok(home, "runner must provide an isolated home");
assert.equal(process.env.ORVLET_DESKTOP_HOME_DIR, home);
app.setPath("userData", join(home, "chromium"));
const phase = process.argv.find((arg) => arg.startsWith("--gpu-recovery-phase="))?.split("=")[1];
assert.ok(phase === "crash" || phase === "disabled" || phase === "reenabled");
const settings = createSettingService();
const observed: Array<{ type: string; reason: string; exitCode: number }> = [];
const signalledPids: number[] = [];
const messages: Array<{ message?: string; buttons?: string[] }> = [];
let saved = 0;
let relaunches = 0;
let window: BrowserWindow | null = null;
let quitting = false;
// The actual native adapter runs; dialog choice is automated and not a human-click acceptance.
dialog.showMessageBox = (async (...args: unknown[]) => {
  const copy = args.at(-1) as { message?: string; buttons?: string[] };
  messages.push({ message: copy.message, buttons: copy.buttons });
  return { response: 0, checkboxChecked: false };
}) as typeof dialog.showMessageBox;
const priorListeners = app.listenerCount("child-process-gone");
const recovery = installDesktopGpuCrashRecovery({
  enabledAtStartup: hardwareAccelerationEnabledAtStartup,
  settingService: settings,
  getParent: () => window,
  preferenceSaved: () => {
    saved += 1;
  },
  relaunch: async () => {
    relaunches += 1;
  },
  isQuitting: () => quitting,
  logger: { info: console.error, warn: console.error },
});
const capture = (_event: unknown, detail: { type: string; reason: string; exitCode: number }) => {
  if (detail.type === "GPU") {
    observed.push({ type: detail.type, reason: detail.reason, exitCode: detail.exitCode });
    console.error(`Fixture GPU exit: ${detail.reason} (${detail.exitCode})`);
  }
};
app.on("child-process-gone", capture);

async function until(predicate: () => boolean | Promise<boolean>, description: string) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(40);
  }
  throw new Error(`Timed out: ${description}`);
}

async function main() {
  await app.whenReady();
  window = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false },
  });
  await window.loadURL(
    "data:text/html,<canvas id='gpu'></canvas><script>document.getElementById('gpu').getContext('webgl')</script>",
  );
  const accelerationEnabled = app.isHardwareAccelerationEnabled();
  if (phase === "crash") {
    assert.equal(hardwareAccelerationEnabledAtStartup, true);
    assert.equal(accelerationEnabled, true, "fixture must initially use acceleration");
    for (let i = 0; i < 3; i++) {
      let pid: number | undefined;
      await until(() => {
        pid = app
          .getAppMetrics()
          .find((metric) => metric.type === "GPU" && !signalledPids.includes(metric.pid))?.pid;
        return pid !== undefined;
      }, "this fixture's next GPU process");
      assert.ok(pid && pid !== process.pid);
      assert.ok(app.getAppMetrics().some((metric) => metric.type === "GPU" && metric.pid === pid));
      signalledPids.push(pid);
      console.error(`Deliberately crashing this fixture's GPU process ${pid}`);
      process.kill(pid, "SIGSEGV");
      await until(() => observed.length === i + 1, "real child-process-gone event");
      assert.equal(observed[i].reason, "crashed");
    }
    await until(
      async () =>
        (await settings.get()).desktopChromiumHardwareAccelerationEnabled === false &&
        messages.length === 1,
      "persisted recovery and prompt",
    );
    assert.equal(saved, 1);
    assert.equal(relaunches, 0, "Later must not relaunch");
    assert.deepEqual(messages[0].buttons, ["Later", "Restart Now"]);
    const raw = JSON.parse(await readFile(join(home, ".orvlet", "v2", "setting.json"), "utf8"));
    assert.equal(raw.gpuFixtureSentinel, "preserved");
  } else {
    const expected = phase === "reenabled";
    assert.equal(hardwareAccelerationEnabledAtStartup, expected);
    assert.equal(
      accelerationEnabled,
      expected,
      "fresh Electron process applies persisted preference",
    );
    assert.equal(saved, 0);
    assert.equal(messages.length, 0);
    if (phase === "disabled") {
      // Existing Help action uses this same service update, followed by an orderly relaunch.
      await settings.update({ desktopChromiumHardwareAccelerationEnabled: true });
    }
  }
  recovery.dispose();
  recovery.dispose();
  app.off("child-process-gone", capture);
  assert.equal(app.listenerCount("child-process-gone"), priorListeners);
  const receipt = {
    phase,
    electron: process.versions.electron,
    chromium: process.versions.chrome,
    hardwareAccelerationEnabledAtStartup,
    accelerationEnabled,
    signalledPids,
    observed,
    saved,
    messages,
    relaunches,
    listenersRemoved: true,
    dialogChoiceAutomated: true,
  };
  await writeFile(join(home, `receipt-${phase}.json`), JSON.stringify(receipt, null, 2));
  console.log(JSON.stringify(receipt, null, 2));
}
main().then(
  () => {
    quitting = true;
    recovery.dispose();
    window?.destroy();
    app.exit(0);
  },
  (error) => {
    console.error(error);
    quitting = true;
    recovery.dispose();
    app.exit(1);
  },
);
setTimeout(() => {
  console.error("GPU crash fixture timed out");
  app.exit(2);
}, 45_000).unref();
