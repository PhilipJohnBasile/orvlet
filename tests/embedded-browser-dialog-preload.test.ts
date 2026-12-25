import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import test from "node:test";
import vm from "node:vm";

// The dialog bridge function is serialized by contextBridge.executeInMainWorld and evaluated in the
// guest page, so it must not reference any bundle-level helper (for example keepNames' `__name`).
const BUILT_PRELOAD = resolve(
  import.meta.dirname,
  "../packages/desktop/out/preload/embeddedBrowserJavaScriptDialog.cjs",
);

test(
  "the built dialog bridge runs standalone in a guest main world and intercepts alert/confirm",
  { skip: existsSync(BUILT_PRELOAD) ? false : "desktop preload not built" },
  () => {
    let mainWorld: { func: (...args: unknown[]) => unknown; args: unknown[] } | undefined;
    const exposed: Record<string, unknown> = {};
    const fakeElectron = {
      contextBridge: {
        exposeInMainWorld: (key: string, api: unknown) => {
          exposed[key] = api;
        },
        executeInMainWorld: (options: { func: (...args: unknown[]) => unknown; args: unknown[] }) => {
          mainWorld = options;
        },
      },
      ipcRenderer: { sendSync: () => ({ handled: true, value: true }), sendToHost: () => {} },
    };
    const realRequire = createRequire(BUILT_PRELOAD);
    const module = { exports: {} };
    vm.runInNewContext(readFileSync(BUILT_PRELOAD, "utf8"), {
      require: (id: string) => (id === "electron" ? fakeElectron : realRequire(id)),
      module,
      exports: module.exports,
      process,
      console,
      TextEncoder,
    });
    assert.ok(mainWorld, "executeInMainWorld was not called");
    const [bridgeKey] = mainWorld.args as [string];

    const shown: Array<[string, string]> = [];
    const guestWindow: Record<string, unknown> = {
      alert: () => {
        throw new Error("native alert must not run");
      },
      confirm: () => {
        throw new Error("native confirm must not run");
      },
      [bridgeKey]: {
        show: (type: string, message: string) => {
          shown.push([type, message]);
          return { handled: true, value: type === "confirm" };
        },
      },
      addEventListener: () => {},
    };
    guestWindow.window = guestWindow;
    // Serialize exactly as Electron does and evaluate with only the guest's globals in scope.
    const guest = vm.createContext(guestWindow);
    vm.runInContext(`(${mainWorld.func.toString()})(${JSON.stringify(bridgeKey)})`, guest);

    (guestWindow.alert as (message: string) => void)("hello");
    assert.equal((guestWindow.confirm as (message: string) => boolean)("sure?"), true);
    assert.deepEqual(shown, [
      ["alert", "hello"],
      ["confirm", "sure?"],
    ]);
  },
);
