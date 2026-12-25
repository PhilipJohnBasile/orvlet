// specs/settings-structure.md (Theme) and the row 986 cold-restart acceptance: on the first settings
// snapshot a stored `themePreference` wins and nothing else is written, so the appearance setting
// survives launches whose renderer storage (`orvlet-theme`) disagrees with settings, for example a
// migrated or legacy profile. Real settings service on a temporary home, the real store and hook.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/themePreferenceSettingsSync.test.ts
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { act, createElement } from "react";
import { settingsHarness } from "./settingsUiHarness.js";

interface Probe {
  theme?: string;
  setTheme?: (theme: "system" | "orvlet-light" | "orvlet-dim" | "orvlet-dark") => void;
  preferDimForSystemDark?: boolean;
  setPreferDimForSystemDark?: (enabled: boolean) => void;
}

interface LaunchResult {
  stored: Record<string, unknown>;
  localTheme: string | null;
  localPreferDim: string | null;
  theme: string | undefined;
  preferDimForSystemDark: boolean | undefined;
  rootAppearance: string | null;
  writes: number;
}

/** One launch: settings file and renderer storage as given; returns what each holds afterwards. */
async function launch(
  stored: Record<string, unknown>,
  localTheme: string | null,
  during?: (probe: Probe) => Promise<void>,
  options?: { localPreferDim?: string | null; osDark?: boolean },
): Promise<LaunchResult> {
  const probe: Probe = {};
  let writes = 0;
  const harness = await settingsHarness(async () => {
    const home = process.env.HOME!;
    await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
    await writeFile(join(home, ".orvlet", "v2", "setting.json"), JSON.stringify(stored));
    const media = {
      matches: options?.osDark === true,
      addEventListener() {},
      removeEventListener() {},
      addListener() {},
      removeListener() {},
    };
    Object.defineProperty(window, "matchMedia", { configurable: true, value: () => media });
    if (localTheme !== null) window.localStorage.setItem("orvlet-theme", localTheme);
    if (options?.localPreferDim !== undefined && options.localPreferDim !== null) {
      window.localStorage.setItem("orvlet-prefer-dim-for-system-dark", options.localPreferDim);
    }
    const { StoreProvider, useOrvletStore } = await import("../src/store/StoreProvider.js");
    const { useThemePreferenceSettingsSync } = await import("../src/hooks/useThemePreferenceSettingsSync.js");
    const broadcastService = { send: async () => undefined, onMessage: () => ({ dispose() {} }) };
    function ThemeSync() {
      useThemePreferenceSettingsSync();
      probe.theme = useOrvletStore((state) => state.theme);
      probe.setTheme = useOrvletStore((state) => state.setTheme);
      probe.preferDimForSystemDark = useOrvletStore((state) => state.preferDimForSystemDark);
      probe.setPreferDimForSystemDark = useOrvletStore((state) => state.setPreferDimForSystemDark);
      return null;
    }
    return function Root() {
      return createElement(StoreProvider, { broadcastService: broadcastService as never, children: createElement(ThemeSync) });
    };
  });
  const update = harness.settingService.update.bind(harness.settingService);
  harness.settingService.update = async (patch) => {
    writes += 1;
    await update(patch);
  };
  const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 150)));
  try {
    for (let round = 0; round < 4; round += 1) await settle();
    if (during) {
      await during(probe);
      for (let round = 0; round < 4; round += 1) await settle();
    }
    return {
      stored: JSON.parse(await readFile(harness.settingsFile, "utf8")),
      localTheme: window.localStorage.getItem("orvlet-theme"),
      localPreferDim: window.localStorage.getItem("orvlet-prefer-dim-for-system-dark"),
      theme: probe.theme,
      preferDimForSystemDark: probe.preferDimForSystemDark,
      rootAppearance: document.documentElement.getAttribute("data-theme-appearance"),
      writes,
    };
  } finally {
    await harness.dispose();
  }
}

const profile = (themePreference?: string) => ({
  settingsSyncFirstRunPromptHandled: true,
  messageStreamShowReasoningMigrationInitialized: true,
  askUserQuestionAutoResolutionEnabled: true,
  recentProjects: ["/work/alpha"],
  ...(themePreference ? { themePreference } : {}),
});

test("a stored theme wins over renderer storage without being overwritten, launch after launch", async () => {
  // A profile whose renderer storage has no theme (cleared, migrated or legacy) keeps its stored choice.
  const first = await launch(profile("orvlet-dark"), null);
  assert.equal(first.stored.themePreference, "orvlet-dark", "the stored theme is not replaced by the boot default");
  assert.equal(first.theme, "orvlet-dark", "the stored theme is applied");
  assert.equal(first.localTheme, "orvlet-dark", "renderer storage now mirrors settings");
  assert.equal(first.writes, 0, "nothing is written on the first snapshot");
  assert.deepEqual(first.stored.recentProjects, ["/work/alpha"]);

  // Cold restarts of the same profile stay on the same choice and write nothing.
  let previous = first;
  for (let restart = 0; restart < 2; restart += 1) {
    const next = await launch(previous.stored, previous.localTheme);
    assert.equal(next.stored.themePreference, "orvlet-dark", `restart ${restart + 1}: stored theme kept`);
    assert.equal(next.theme, "orvlet-dark", `restart ${restart + 1}: theme applied`);
    assert.equal(next.writes, 0, `restart ${restart + 1}: nothing written`);
    previous = next;
  }
});

test("a stored theme that disagrees with renderer storage wins and the two stop alternating", async () => {
  const first = await launch(profile("system"), "orvlet-dark");
  assert.equal(first.stored.themePreference, "system");
  assert.equal(first.theme, "system");
  assert.equal(first.localTheme, "system");
  assert.equal(first.writes, 0);
  const second = await launch(first.stored, first.localTheme);
  assert.equal(second.stored.themePreference, "system");
  assert.equal(second.theme, "system");
  assert.equal(second.writes, 0);
});

test("a choice made after the first snapshot is saved, and an older local choice is copied once", async () => {
  const changed = await launch(profile("orvlet-dark"), null, async (probe) => {
    await act(async () => probe.setTheme?.("orvlet-light"));
  });
  assert.equal(changed.stored.themePreference, "orvlet-light", "a user change after reconciliation is saved");
  assert.equal(changed.writes, 1);
  const restarted = await launch(changed.stored, changed.localTheme);
  assert.equal(restarted.stored.themePreference, "orvlet-light");
  assert.equal(restarted.theme, "orvlet-light");
  assert.equal(restarted.writes, 0);

  const copied = await launch(profile(), "orvlet-dark");
  assert.equal(copied.stored.themePreference, "orvlet-dark", "an explicit local choice is copied to settings");
  assert.equal(copied.writes, 1, "copied once");
  const untouched = await launch(profile(), null);
  assert.equal(untouched.stored.themePreference, undefined, "with no choice anywhere nothing is written");
  assert.equal(untouched.theme, "system");
  assert.equal(untouched.writes, 0);
});

test("orvlet-dim persists through settings round-trips without being overwritten", async () => {
  const switched = await launch(profile("orvlet-dark"), null, async (probe) => {
    await act(async () => probe.setTheme?.("orvlet-dim"));
  });
  assert.equal(switched.stored.themePreference, "orvlet-dim");
  assert.equal(switched.theme, "orvlet-dim");
  assert.equal(switched.localTheme, "orvlet-dim");
  assert.equal(switched.writes, 1);

  const restarted = await launch(switched.stored, switched.localTheme);
  assert.equal(restarted.stored.themePreference, "orvlet-dim");
  assert.equal(restarted.theme, "orvlet-dim");
  assert.equal(restarted.writes, 0);
});

test("preferDimForSystemDark persists, applies Dim under System + OS Dark, and survives restarts without spurious writes", async () => {
  const toggled = await launch(
    profile("system"),
    "system",
    async (probe) => {
      await act(async () => probe.setPreferDimForSystemDark?.(true));
    },
    { osDark: true },
  );
  assert.equal(toggled.stored.preferDimForSystemDark, true);
  assert.equal(toggled.preferDimForSystemDark, true);
  assert.equal(toggled.localPreferDim, "true");
  assert.equal(toggled.rootAppearance, "dim");
  assert.equal(toggled.writes, 1);

  // Cold restart with cleared localStorage: settings win, root resolves to dim, zero writes.
  const restarted = await launch(toggled.stored, null, undefined, { osDark: true });
  assert.equal(restarted.stored.preferDimForSystemDark, true);
  assert.equal(restarted.preferDimForSystemDark, true);
  assert.equal(restarted.localPreferDim, "true");
  assert.equal(restarted.rootAppearance, "dim");
  assert.equal(restarted.writes, 0);

  // Under OS Light with the same setting on: resolves to light, zero writes.
  const daylight = await launch(toggled.stored, restarted.localTheme, undefined, {
    localPreferDim: restarted.localPreferDim,
    osDark: false,
  });
  assert.equal(daylight.preferDimForSystemDark, true);
  assert.equal(daylight.rootAppearance, "light");
  assert.equal(daylight.writes, 0);
});
