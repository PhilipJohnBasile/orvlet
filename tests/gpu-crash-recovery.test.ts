import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildGpuCrashRecoveryMessage,
  buildGpuCrashRecoverySaveError,
  GPU_CRASH_RECOVERY_WINDOW_MS,
  GpuCrashRecoveryController,
  type GpuCrashRecoveryPorts,
} from "../packages/desktop/src/main/gpuCrashRecoveryController.js";
import { applyEarlyChromiumHardwareAccelerationBootstrap } from "../packages/desktop/src/main/desktopChromiumHardwareAccelerationBootstrap.js";
import { createSettingService } from "../packages/services/src/setting/settingService.js";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

function fixture(overrides: Partial<GpuCrashRecoveryPorts> = {}) {
  const state = {
    enabled: true,
    now: 1,
    quitting: false,
    reads: 0,
    saves: 0,
    saved: 0,
    restartPrompts: 0,
    retryPrompts: 0,
    relaunches: 0,
    warnings: [] as string[],
  };
  const ports: GpuCrashRecoveryPorts = {
    enabledAtStartup: true,
    readEnabled: async () => {
      state.reads += 1;
      return state.enabled;
    },
    persistDisabled: async () => {
      state.saves += 1;
      state.enabled = false;
    },
    preferenceSaved: () => {
      state.saved += 1;
    },
    askRestart: async () => {
      state.restartPrompts += 1;
      return "later";
    },
    askRetry: async () => {
      state.retryPrompts += 1;
      return "later";
    },
    relaunch: async () => {
      state.relaunches += 1;
    },
    isQuitting: () => state.quitting,
    now: () => state.now,
    logger: { info: () => undefined, warn: (message) => state.warnings.push(message) },
    ...overrides,
  };
  const controller = new GpuCrashRecoveryController(ports);
  const crash = () => controller.observe({ type: "GPU", reason: "crashed" });
  const threshold = async () => {
    await crash();
    await crash();
    await crash();
  };
  return { state, ports, controller, crash, threshold };
}

test("three GPU crashes save the existing preference once, with Later leaving this launch running", async () => {
  const f = fixture();
  await f.crash();
  await f.crash();
  assert.equal(f.state.saves, 0);
  await f.crash();
  assert.equal(f.state.enabled, false);
  assert.equal(f.state.saves, 1);
  assert.equal(f.state.saved, 1);
  assert.equal(f.state.restartPrompts, 1);
  assert.equal(f.state.relaunches, 0);
  await f.threshold();
  assert.equal(f.state.saves, 1);
  assert.equal(f.state.restartPrompts, 1);
});

test("counts only unexpected GPU exits, excluding clean, killed, eviction and renderer exits", async () => {
  const f = fixture();
  for (const reason of ["clean-exit", "killed", "memory-eviction", "unknown"]) {
    for (let i = 0; i < 3; i++) await f.controller.observe({ type: "GPU", reason });
  }
  for (const type of ["Renderer", "Utility", "Unknown"]) {
    for (let i = 0; i < 3; i++) await f.controller.observe({ type, reason: "crashed" });
  }
  assert.equal(f.state.reads, 0);
  for (const reason of ["abnormal-exit", "crashed", "oom", "launch-failed", "integrity-failure"]) {
    const current = fixture();
    for (let i = 0; i < 3; i++) await current.controller.observe({ type: "GPU", reason });
    assert.equal(current.state.saves, 1, reason);
  }
});

test("rolling five-minute window expires old crashes and rejects timestamps after clock rollback", async () => {
  const f = fixture();
  await f.crash();
  await f.crash();
  f.state.now += GPU_CRASH_RECOVERY_WINDOW_MS + 1;
  await f.crash();
  assert.equal(f.state.saves, 0);
  f.state.now = 0;
  await f.crash();
  await f.crash();
  assert.equal(f.state.saves, 0);
  await f.crash();
  assert.equal(f.state.saves, 1);
});

test("disabled at startup does not monitor; a preference disabled manually before recovery is left alone", async () => {
  const launch = fixture({ enabledAtStartup: false });
  await launch.threshold();
  assert.equal(launch.state.reads, 0);
  const manual = fixture();
  manual.state.enabled = false;
  await manual.threshold();
  assert.equal(manual.state.saves, 0);
  assert.equal(manual.state.restartPrompts, 0);
});

test("duplicate events do not count twice and a burst during pending recovery opens one sheet", async () => {
  const gate = deferred<boolean>();
  const f = fixture({ readEnabled: () => gate.promise });
  const event = {};
  const detail = { type: "GPU", reason: "crashed" };
  for (let i = 0; i < 5; i++) await f.controller.observe(detail, event);
  assert.equal(f.state.saves, 0);
  await f.crash();
  const operation = f.crash();
  const duplicate = f.crash();
  assert.equal(operation, duplicate);
  gate.resolve(true);
  // Post-save read must see the saved setting.
  f.ports.readEnabled = async () => f.state.enabled;
  await operation;
  assert.equal(f.state.saves, 1);
  assert.equal(f.state.restartPrompts, 1);
});

test("failed save retries only on explicit Retry and never claims success before persistence", async () => {
  const f = fixture();
  let attempts = 0;
  f.ports.persistDisabled = async () => {
    if (++attempts === 1) throw new Error("injected write failure");
    f.state.enabled = false;
  };
  f.ports.askRetry = async () => {
    assert.equal(f.state.saved, 0);
    assert.equal(f.state.restartPrompts, 0);
    f.state.retryPrompts += 1;
    return "retry";
  };
  await f.threshold();
  assert.equal(attempts, 2);
  assert.equal(f.state.retryPrompts, 1);
  assert.equal(f.state.saved, 1);
  assert.equal(f.state.restartPrompts, 1);
});

test("failed read and Later do not retry in the background; a new crash group can recover", async () => {
  const f = fixture();
  f.ports.readEnabled = async () => {
    throw new Error("read failure");
  };
  await f.threshold();
  assert.equal(f.state.retryPrompts, 1);
  assert.equal(f.state.saves, 0);
  assert.equal(f.state.relaunches, 0);
  f.ports.readEnabled = async () => f.state.enabled;
  await f.threshold();
  assert.equal(f.state.saves, 1);
});

test("a preference change during the read invalidates recovery before its settings write", async () => {
  const read = deferred<boolean>();
  const f = fixture({ readEnabled: () => read.promise });
  await f.crash();
  await f.crash();
  const operation = f.crash();
  await Promise.resolve();
  f.controller.preferenceChanged();
  read.resolve(true);
  await operation;
  assert.equal(f.state.saves, 0);
  assert.equal(f.state.restartPrompts, 0);
});

test("a later settings writer wins without an inaccurate prompt or another automatic override", async () => {
  const f = fixture();
  f.ports.persistDisabled = async () => {
    f.state.saves += 1;
    f.state.enabled = true; // The serialized user write after recovery wins.
  };
  await f.threshold();
  assert.equal(f.state.saves, 1);
  assert.equal(f.state.restartPrompts, 0);
  await f.threshold();
  assert.equal(f.state.saves, 1);
});

test("a preference change while the recovery sheet is open cancels its restart result", async () => {
  const response = deferred<"restart" | "later">();
  const shown = deferred<void>();
  const f = fixture({
    askRestart: () => {
      shown.resolve();
      return response.promise;
    },
  });
  const operation = f.threshold();
  await shown.promise;
  f.controller.preferenceChanged();
  f.state.enabled = true;
  response.resolve("restart");
  await operation;
  assert.equal(f.state.relaunches, 0);
  await f.threshold();
  assert.equal(f.state.saves, 1);
});

test("restart rechecks the saved preference even without an in-process settings notification", async () => {
  const f = fixture();
  f.ports.askRestart = async () => {
    f.state.enabled = true;
    return "restart";
  };
  await f.threshold();
  assert.equal(f.state.relaunches, 0);
  const accepted = fixture({ askRestart: async () => "restart" });
  await accepted.threshold();
  assert.equal(accepted.state.relaunches, 1);
  assert.equal(accepted.state.reads, 3);
});

test("shutdown before the initial read, during a write and during a dialog suppresses further effects", async () => {
  const early = fixture();
  early.state.quitting = true;
  await early.threshold();
  assert.equal(early.state.reads, 0);
  const gate = deferred<void>();
  const entered = deferred<void>();
  const writing = fixture({
    persistDisabled: () => {
      entered.resolve();
      return gate.promise;
    },
  });
  const pendingWrite = writing.threshold();
  await entered.promise;
  writing.controller.dispose();
  gate.resolve();
  await pendingWrite;
  assert.equal(writing.state.restartPrompts, 0);
  assert.equal(writing.state.saved, 0);
  const dialog = fixture();
  dialog.ports.askRestart = async () => {
    dialog.state.quitting = true;
    return "restart";
  };
  await dialog.threshold();
  assert.equal(dialog.state.relaunches, 0);
});

test("prompt failure is consumed and a retry dialog result after disposal is ignored", async () => {
  const f = fixture({
    askRestart: async () => {
      throw new Error("dialog failure");
    },
  });
  await f.threshold();
  assert.equal(f.state.relaunches, 0);
  assert.equal(f.state.warnings.length, 1);
  const retry = fixture({
    persistDisabled: async () => {
      throw new Error("write failure");
    },
  });
  retry.ports.askRetry = async () => {
    retry.controller.dispose();
    return "retry";
  };
  await retry.threshold();
  assert.equal(retry.state.warnings.length, 1);
});

test("recovery copy truthfully describes next launch, task interruption, re-enable and save failure", () => {
  const message = buildGpuCrashRecoveryMessage();
  assert.deepEqual(message.buttons, ["Later", "Restart Now"]);
  assert.equal(message.defaultId, 0);
  assert.match(message.detail, /next time Orvlet starts/);
  assert.match(message.detail, /stops running tasks/);
  assert.match(message.detail, /Enable GPU Acceleration/);
  assert.match(message.detail, /Metal/);
  const failure = buildGpuCrashRecoverySaveError();
  assert.deepEqual(failure.buttons, ["Later", "Retry"]);
  assert.match(failure.detail, /could not save/);
  assert.doesNotMatch(failure.detail, /has been disabled/);
});

test("real settings persistence preserves concurrent and unknown data, and bootstrap disables on reload", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-gpu-recovery-settings-"));
  const previous = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previous;
    await rm(home, { recursive: true, force: true });
  });
  const directory = join(home, ".orvlet", "v2");
  const path = join(directory, "setting.json");
  await mkdir(directory, { recursive: true });
  await writeFile(
    path,
    JSON.stringify({ desktopChromiumHardwareAccelerationEnabled: true, futureField: "preserve" }),
  );
  const settings = createSettingService();
  const f = fixture({
    readEnabled: async () =>
      (await settings.get()).desktopChromiumHardwareAccelerationEnabled ?? true,
    persistDisabled: async () => {
      await Promise.all([
        settings.update({ desktopChromiumHardwareAccelerationEnabled: false }),
        settings.update({ memoryEnabled: true }),
      ]);
    },
  });
  await f.threshold();
  const raw = JSON.parse(await readFile(path, "utf8"));
  assert.equal(raw.desktopChromiumHardwareAccelerationEnabled, false);
  assert.equal(raw.memoryEnabled, true);
  assert.equal(raw.futureField, "preserve");
  assert.equal(
    (await createSettingService().get()).desktopChromiumHardwareAccelerationEnabled,
    false,
  );
  let disabled = 0;
  assert.equal(
    applyEarlyChromiumHardwareAccelerationBootstrap({
      disableHardwareAcceleration: () => disabled++,
    }),
    false,
  );
  assert.equal(disabled, 1);
  await settings.update({ desktopChromiumHardwareAccelerationEnabled: true });
  assert.equal(
    applyEarlyChromiumHardwareAccelerationBootstrap({
      disableHardwareAcceleration: () => disabled++,
    }),
    true,
  );
  assert.equal(disabled, 1);
});

test("Help toggle invalidates recovery before admitting its manual preference write", async () => {
  const source = await readFile(
    new URL("../packages/desktop/src/main/desktopCommandHandlers.ts", import.meta.url),
    "utf8",
  );
  assert.match(
    source,
    /persist: \(enabled\) => \{\s*options\.onGpuAccelerationPreferenceChangeStarted\?\.\(\);\s*return options\.settingService\.update\(\{ desktopChromiumHardwareAccelerationEnabled: enabled \}\)/,
  );
});
