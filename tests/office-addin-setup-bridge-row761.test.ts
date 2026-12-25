// Row 761: the CreateDocument card renders **Set up Orvlet add-in** only when the platform offers
// `setupOfficeAddin`. The preload exposed it, but the desktop platform adapter did not forward it, so
// the button never appeared in a real Electron run. Every Office bridge method must reach the platform.
import assert from "node:assert/strict";
import test from "node:test";

const REFUSAL = "Install Word, Excel, or PowerPoint before setting up the Orvlet add-in.";

async function withPreload<T>(orvlet: Record<string, unknown>, run: () => Promise<T>): Promise<T> {
  const priorWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { orvlet } });
  try {
    return await run();
  } finally {
    if (priorWindow) Object.defineProperty(globalThis, "window", priorWindow);
    else Reflect.deleteProperty(globalThis, "window");
  }
}

test("desktop platform forwards Office add-in setup through the preload bridge", async () => {
  let calls = 0;
  await withPreload(
    {
      setupOfficeAddin: async () => {
        calls += 1;
        return { ok: false, problem: REFUSAL };
      },
    },
    async () => {
      const { createDesktopPlatform } = await import("../packages/desktop/src/renderer/src/desktopPlatform.ts");
      const platform = createDesktopPlatform({ isLocalDevelopmentRuntime: false });
      assert.equal(typeof platform.setupOfficeAddin, "function");
      assert.deepEqual(await platform.setupOfficeAddin?.(), { ok: false, problem: REFUSAL });
      assert.equal(calls, 1);
    },
  );
});

test("desktop platform offers every Office bridge method the CreateDocument card uses", async () => {
  const seen: string[] = [];
  await withPreload(
    {
      setupOfficeAddin: async () => (seen.push("setup"), { ok: false, problem: REFUSAL }),
      getInstalledOfficeApps: async () => (seen.push("installed"), []),
      openInOfficeApp: async () => (seen.push("open"), { ok: false, problem: "Not installed." }),
    },
    async () => {
      const { createDesktopPlatform } = await import("../packages/desktop/src/renderer/src/desktopPlatform.ts");
      const platform = createDesktopPlatform({ isLocalDevelopmentRuntime: false });
      await platform.setupOfficeAddin?.();
      await platform.getInstalledOfficeApps?.();
      await platform.openInOfficeApp?.("/tmp/notes.docx", "word");
      assert.deepEqual(seen, ["setup", "installed", "open"]);
    },
  );
});
