import assert from "node:assert/strict";
import test from "node:test";

test("desktop platform forwards app-lock availability through the preload bridge", async () => {
  let calls = 0;
  let available = true;
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      orvlet: {
        getAppLockAvailability: async () => {
          calls += 1;
          return available;
        },
      },
    },
  });

  try {
    const { createDesktopPlatform } = await import("../packages/desktop/src/renderer/src/desktopPlatform.ts");
    const platform = createDesktopPlatform({ isLocalDevelopmentRuntime: false });
    assert.equal(await platform.getAppLockAvailability?.(), true);
    available = false;
    assert.equal(await platform.getAppLockAvailability?.(), false);
    assert.equal(calls, 2);
  } finally {
    if (priorWindow) Object.defineProperty(globalThis, "window", priorWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
});
