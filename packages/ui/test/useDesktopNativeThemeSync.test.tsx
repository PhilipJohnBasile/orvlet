import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { DesktopTitleBarTheme, IPlatformService } from "@orvlet/shared";
import {
  resolveNativeTitleBarTheme,
  shouldSyncDesktopNativeTheme,
  useDesktopNativeThemeSync,
} from "../src/root/useDesktopNativeThemeSync.js";
import type { Theme } from "../src/useTheme.js";

function createThemeSyncPlatform(
  calls: DesktopTitleBarTheme[],
  impl?: (theme: DesktopTitleBarTheme) => Promise<void>,
): IPlatformService {
  return {
    setTitleBarTheme: async (theme: DesktopTitleBarTheme) => {
      calls.push(theme);
      if (impl) {
        await impl(theme);
      }
    },
  } as unknown as IPlatformService;
}

function ThemeSyncProbe({
  enabled,
  isDesktop,
  isMacDesktop,
  supportsNativeThemeSync,
  platform,
  theme,
}: {
  enabled: boolean;
  isDesktop?: boolean;
  isMacDesktop?: boolean;
  supportsNativeThemeSync?: boolean;
  platform: IPlatformService;
  theme: Theme;
}) {
  useDesktopNativeThemeSync({
    enabled,
    isDesktop,
    isMacDesktop,
    supportsNativeThemeSync,
    platform,
    theme,
  });
  return null;
}

test("resolveNativeTitleBarTheme maps Light, Dark, Dim (dark chrome), and System accurately", () => {
  assert.equal(resolveNativeTitleBarTheme("light"), "light");
  assert.equal(resolveNativeTitleBarTheme("orvlet-light"), "light");
  assert.equal(resolveNativeTitleBarTheme("dim"), "dark");
  assert.equal(resolveNativeTitleBarTheme("orvlet-dim"), "dark");
  assert.equal(resolveNativeTitleBarTheme("dark"), "dark");
  assert.equal(resolveNativeTitleBarTheme("orvlet-dark"), "dark");
  assert.equal(resolveNativeTitleBarTheme("system"), "system");
});

test("shouldSyncDesktopNativeTheme honors narrow capability defaults and explicit overrides", () => {
  assert.equal(shouldSyncDesktopNativeTheme({ enabled: false, isDesktop: true }), false);
  assert.equal(shouldSyncDesktopNativeTheme({ enabled: true, isDesktop: true, isMacDesktop: false }), true);
  assert.equal(shouldSyncDesktopNativeTheme({ enabled: true, isDesktop: false, isMacDesktop: true }), true);
  assert.equal(shouldSyncDesktopNativeTheme({ enabled: true, isDesktop: false, isMacDesktop: false }), false);
  assert.equal(
    shouldSyncDesktopNativeTheme({
      enabled: true,
      isDesktop: false,
      isMacDesktop: false,
      supportsNativeThemeSync: true,
    }),
    true,
  );
  assert.equal(
    shouldSyncDesktopNativeTheme({
      enabled: true,
      isDesktop: true,
      isMacDesktop: true,
      supportsNativeThemeSync: false,
    }),
    false,
  );
});

test("useDesktopNativeThemeSync syncs Light, Dim, Dark, and System in Electron (isDesktop: true)", async () => {
  const calls: DesktopTitleBarTheme[] = [];
  const platform = createThemeSyncPlatform(calls);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    for (const [theme, expected] of [
      ["orvlet-light", "light"],
      ["orvlet-dim", "dark"],
      ["orvlet-dark", "dark"],
      ["system", "system"],
    ] as const) {
      await act(async () => {
        root.render(
          <ThemeSyncProbe enabled={true} isDesktop={true} isMacDesktop={false} platform={platform} theme={theme} />,
        );
      });
      assert.equal(calls.at(-1), expected);
    }
    assert.deepEqual(calls, ["light", "dark", "dark", "system"]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("useDesktopNativeThemeSync syncs Light, Dim, Dark, and System in OrvletMac (isDesktop: false, isMacDesktop: true)", async () => {
  const calls: DesktopTitleBarTheme[] = [];
  const platform = createThemeSyncPlatform(calls);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    // Startup gate keeps native appearance untouched until the main surface is entered.
    await act(async () => {
      root.render(
        <ThemeSyncProbe
          enabled={false}
          isDesktop={false}
          isMacDesktop={true}
          platform={platform}
          theme="orvlet-dim"
        />,
      );
    });
    assert.deepEqual(calls, [], "startup gate defers titlebar sync until enabled");

    for (const [theme, expected] of [
      ["orvlet-dim", "dark"],
      ["orvlet-light", "light"],
      ["orvlet-dark", "dark"],
      ["system", "system"],
    ] as const) {
      await act(async () => {
        root.render(
          <ThemeSyncProbe enabled={true} isDesktop={false} isMacDesktop={true} platform={platform} theme={theme} />,
        );
      });
      assert.equal(calls.at(-1), expected);
    }
    assert.deepEqual(calls, ["dark", "light", "dark", "system"]);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("useDesktopNativeThemeSync stays disabled on plain browser web (isDesktop: false, isMacDesktop: false)", async () => {
  const calls: DesktopTitleBarTheme[] = [];
  const platform = createThemeSyncPlatform(calls);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  try {
    for (const theme of ["orvlet-light", "orvlet-dim", "orvlet-dark", "system"] as const) {
      await act(async () => {
        root.render(
          <ThemeSyncProbe enabled={true} isDesktop={false} isMacDesktop={false} platform={platform} theme={theme} />,
        );
      });
    }
    assert.deepEqual(calls, []);
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("useDesktopNativeThemeSync ignores late rejection after unmount", async () => {
  let rejectSync!: (error: Error) => void;
  const calls: DesktopTitleBarTheme[] = [];
  const platform = createThemeSyncPlatform(
    calls,
    () =>
      new Promise<void>((_resolve, reject) => {
        rejectSync = reject;
      }),
  );
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);

  await act(async () => {
    root.render(
      <ThemeSyncProbe enabled={true} isDesktop={false} isMacDesktop={true} platform={platform} theme="orvlet-dark" />,
    );
  });
  assert.deepEqual(calls, ["dark"]);

  await act(async () => root.unmount());
  container.remove();

  // Settling after disposal must not throw an unhandled rejection.
  rejectSync(new Error("window closed"));
  await new Promise((resolve) => setTimeout(resolve, 0));
});
