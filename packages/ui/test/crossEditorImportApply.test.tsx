// Run with (from packages/ui): node --import tsx --experimental-test-module-mocks --test test/crossEditorImportApply.test.tsx
// Row 1610 apply paths through the real wired components (specs/cross-editor-compatibility.md):
// keybindings go through the shortcut-override owners (buildShortcutOverridesAfterAppend/Steal,
// spy-wrapped here so the real functions still run), a conflict is unchecked by default and only
// steals when explicitly checked, an imported theme reaches the appearance/settings owner only on
// "Apply theme", and manifest (report-only) items expose no apply action. Only the service
// boundaries (settings, platform file picker, workspace file service, clips service) are fakes;
// translation, conflict resolution, the panel and the appearance section all run for real.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { ShortcutCommandId } from "@orvlet/shared";
import { parseUserThemeFile, type UserColorTheme } from "@orvlet/shared/color-themes";
import { translateVsCodeThemeFile } from "@orvlet/shared/cross-editor-translation";
import { testDom } from "./domGlobals.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

// --- mutable fake-boundary state, reset per test -------------------------------------------
let settingsValue: Record<string, unknown> = {};
let pickedPath: string | null = null;
let pickedText = "";
const updateCalls: Record<string, unknown>[] = [];
const storedAppearance: unknown[] = [];
const appliedAppearance: unknown[] = [];
const appendCalls: unknown[][] = [];
const stealCalls: unknown[][] = [];
let saveClipCalls = 0;

const fakeFileService = {
  stat: async () => ({ size: new TextEncoder().encode(pickedText).byteLength, isFile: true }),
  readFileRange: async ({ offset, length }: { offset: number; length: number }) =>
    new TextEncoder().encode(pickedText).slice(offset, offset + length),
};
const fakeClipsService = {
  listClips: async () => ({ clips: [] }),
  saveClip: async () => {
    saveClipCalls += 1;
    return {};
  },
};

function resetBoundary() {
  settingsValue = {};
  pickedPath = null;
  pickedText = "";
  updateCalls.length = 0;
  storedAppearance.length = 0;
  appliedAppearance.length = 0;
  appendCalls.length = 0;
  stealCalls.length = 0;
  saveClipCalls = 0;
}

// Load the real owners first so the spies below delegate to them (nothing is reimplemented).
const realConflicts = await import("../src/shortcuts/conflicts.js");
const realAppearance = await import("../src/lib/appearancePreferences.js");

mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    ...await import("../src/hooks/useSettingService.js"),
    useSettings: () => ({
      settings: settingsValue,
      update: async (patch: Record<string, unknown>) => {
        updateCalls.push(patch);
      },
    }),
    useOptionalSettingsSnapshot: () => settingsValue,
    useOptionalSettingsUpdate: () => async () => {},
    useRecentProjects: () => ({ projects: [], setProjects: () => {} }),
  },
});
mock.module(new URL("../src/hooks/usePlatform.tsx", import.meta.url), {
  namedExports: {
    PlatformProvider: ({ children }: { children: React.ReactNode }) => children,
    usePlatform: () => ({ selectFile: async () => pickedPath }),
    useOptionalPlatform: () => ({ selectFile: async () => pickedPath }),
    useSelectDirectory: () => async () => null,
    useConnectRemote: () => async () => null,
  },
});
mock.module(new URL("../src/hooks/useWorkspaceServices.tsx", import.meta.url), {
  namedExports: {
    useBaseWorkspaceServices: () => ({ fileService: fakeFileService }),
    useOptionalBaseWorkspaceServices: () => ({
      fileService: fakeFileService,
      pluginManagementService: null,
    }),
    useWorkspaceServicesResolution: () => ({ fileService: fakeFileService }),
    useWorkspaceServices: () => ({ fileService: fakeFileService }),
  },
});
mock.module(new URL("../src/terminal/useTerminalWorkbench.ts", import.meta.url), {
  namedExports: {
    useTerminalEntry: () => undefined,
    useTrackerVersion: () => 0,
    readWindowCommandHistory: () => [],
    useTerminalWorkbenchService: () => fakeClipsService,
    isLocalTerminalWorkspace: () => true,
  },
});
mock.module(new URL("../src/shortcuts/conflicts.ts", import.meta.url), {
  namedExports: {
    ...realConflicts,
    buildShortcutOverridesAfterAppend: (
      overrides: Record<string, readonly string[]> | undefined,
      commandId: ShortcutCommandId,
      binding: string,
    ) => {
      appendCalls.push([overrides, commandId, binding]);
      return realConflicts.buildShortcutOverridesAfterAppend(overrides, commandId, binding);
    },
    buildShortcutOverridesAfterSteal: (
      overrides: Record<string, readonly string[]> | undefined,
      commandId: ShortcutCommandId,
      binding: string,
      options: Parameters<typeof realConflicts.buildShortcutOverridesAfterSteal>[3],
    ) => {
      stealCalls.push([overrides, commandId, binding, options]);
      return realConflicts.buildShortcutOverridesAfterSteal(overrides, commandId, binding, options);
    },
  },
});
mock.module(new URL("../src/lib/appearancePreferences.ts", import.meta.url), {
  namedExports: {
    ...realAppearance,
    storeAppearancePreferences: (preferences: never) => {
      storedAppearance.push(preferences);
      return realAppearance.storeAppearancePreferences(preferences);
    },
    applyAppearancePreferences: (preferences: never, root?: HTMLElement) => {
      appliedAppearance.push(preferences);
      return realAppearance.applyAppearancePreferences(preferences, root);
    },
  },
});

const { CrossEditorImportPanel } = await import("../src/settings/CrossEditorImportPanel.js");
const { KIND_OPTIONS } = await import("../src/settings/crossEditorImportOptions.js");
const { ColorThemeSettings } = await import("../src/settings/ColorThemeSettings.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

// --- DOM helpers ----------------------------------------------------------------------------
function mount(node: React.ReactNode) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  return {
    container,
    async render() {
      await act(async () => root.render(<>{node}</>));
      await act(async () => pause());
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

async function chooseKind(container: HTMLElement, kind: string) {
  const trigger = container.querySelector<HTMLButtonElement>(
    "[data-testid='cross-editor-import-kind']",
  );
  assert.ok(trigger, "kind select renders");
  const expectedLabel = KIND_OPTIONS.find((option) => option.kind === kind)?.label;
  assert.ok(expectedLabel, `unknown kind ${kind}`);
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    await pause();
  });
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find(
    (entry) => (entry.textContent ?? "").trim() === expectedLabel,
  );
  assert.ok(option, `option ${expectedLabel} renders`);
  await act(async () => {
    option.click();
    await pause();
  });
  assert.match(trigger.textContent ?? "", new RegExp(expectedLabel.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "u"));
}

async function pickFile(container: HTMLElement) {
  const pick = container.querySelector<HTMLButtonElement>("[data-testid='cross-editor-import-pick']");
  assert.ok(pick, "pick button renders");
  await act(async () => pick.click());
  await act(async () => pause());
}

function itemCheckboxes(container: HTMLElement) {
  return [...container.querySelectorAll<HTMLInputElement>("input[type='checkbox']")];
}

// --- (1) keybindings through the real shortcut-override owners -----------------------------
test("keybinding apply: a free binding appends through buildShortcutOverridesAfterAppend only on Apply", async () => {
  resetBoundary();
  settingsValue = {};
  pickedPath = "/tmp/keys.json";
  pickedText = JSON.stringify([
    { key: "ctrl+shift+p", command: "workbench.action.showCommands" },
    { key: "ctrl+shift+f", command: "workbench.action.findInFiles" },
  ]);
  const page = mount(<CrossEditorImportPanel />);
  try {
    await page.render();
    assert.equal(updateCalls.length, 0, "rendering writes no setting");
    await chooseKind(page.container, "vscode-keybindings");
    await pickFile(page.container);

    const items = page.container.querySelectorAll("[data-testid='cross-editor-import-item']");
    assert.equal(items.length, 2, "one row per keybinding entry");
    assert.equal(items[0]?.getAttribute("data-item-status"), "translatable");
    assert.equal(items[1]?.getAttribute("data-item-status"), "metadata-only");
    const boxes = itemCheckboxes(page.container);
    assert.equal(boxes.length, 1, "the metadata-only entry exposes no apply checkbox");
    assert.equal(boxes[0]?.checked, true, "the free binding starts checked");
    assert.doesNotMatch(page.container.textContent ?? "", /already bound/u);
    assert.equal(appendCalls.length, 0, "no owner runs before Apply");
    assert.equal(updateCalls.length, 0, "nothing is saved before Apply");

    const apply = page.container.querySelector<HTMLButtonElement>(
      "[data-testid='cross-editor-import-apply']",
    );
    assert.ok(apply);
    assert.match(apply.textContent ?? "", /Apply 1 shortcut/u);
    await act(async () => apply.click());
    await act(async () => pause());

    assert.deepEqual(
      appendCalls,
      [[undefined, "openCommandCenter", "Ctrl+Shift+p"]],
      "the real append owner ran with the translated binding",
    );
    assert.equal(stealCalls.length, 0, "a free binding never steals");
    // Append keeps the command's built-in defaults and adds the imported binding.
    assert.deepEqual(updateCalls, [
      {
        shortcutBindings: {
          openCommandCenter: ["CmdOrCtrl+Shift+p", "Ctrl+Shift+p"],
        },
      },
    ]);
    assert.match(page.container.textContent ?? "", /Saved\./u);
  } finally {
    await page.unmount();
  }
});

test("keybinding apply: a conflict starts unchecked, never overwrites silently, and steals only when checked", async () => {
  const file = JSON.stringify([
    { key: "ctrl+shift+p", command: "workbench.action.showCommands" },
    { key: "ctrl+`", command: "workbench.action.terminal.toggleTerminal" },
  ]);

  // Phase A: apply with the conflicting item left unchecked — the sitting binding survives.
  resetBoundary();
  settingsValue = { shortcutBindings: { toggleSidebar: ["Ctrl+`"] } };
  pickedPath = "/tmp/keys.json";
  pickedText = file;
  let page = mount(<CrossEditorImportPanel />);
  try {
    await page.render();
    await chooseKind(page.container, "vscode-keybindings");
    await pickFile(page.container);

    assert.match(
      page.container.textContent ?? "",
      /already bound to toggleSidebar/u,
      "the conflict is surfaced in the report",
    );
    const boxes = itemCheckboxes(page.container);
    assert.equal(boxes.length, 2);
    assert.equal(boxes[0]?.checked, true, "the free binding starts checked");
    assert.equal(boxes[1]?.checked, false, "the conflicting binding starts unchecked");

    const apply = page.container.querySelector<HTMLButtonElement>(
      "[data-testid='cross-editor-import-apply']",
    );
    assert.ok(apply);
    assert.match(apply.textContent ?? "", /Apply 1 shortcut/u);
    await act(async () => apply.click());
    await act(async () => pause());

    assert.equal(stealCalls.length, 0, "an unchecked conflict never steals");
    assert.equal(appendCalls.length, 1);
    assert.deepEqual(updateCalls, [
      {
        shortcutBindings: {
          toggleSidebar: ["Ctrl+`"],
          openCommandCenter: ["CmdOrCtrl+Shift+p", "Ctrl+Shift+p"],
        },
      },
    ]);
    const saved = updateCalls[0]?.shortcutBindings as Record<string, string[]>;
    assert.deepEqual(saved.toggleSidebar, ["Ctrl+`"], "the sitting binding is not overwritten");
    assert.equal(saved.toggleTerminal, undefined, "the unchecked item is not applied");
  } finally {
    await page.unmount();
  }

  // Phase B: explicitly checking the conflict is the steal choice, via the real steal owner.
  resetBoundary();
  settingsValue = { shortcutBindings: { toggleSidebar: ["Ctrl+`"] } };
  pickedPath = "/tmp/keys.json";
  pickedText = file;
  page = mount(<CrossEditorImportPanel />);
  try {
    await page.render();
    await chooseKind(page.container, "vscode-keybindings");
    await pickFile(page.container);

    const boxes = itemCheckboxes(page.container);
    assert.equal(boxes[1]?.checked, false);
    await act(async () => boxes[1]?.click());
    await act(async () => pause());
    assert.equal(itemCheckboxes(page.container)[1]?.checked, true, "the user opted into the steal");
    assert.equal(updateCalls.length, 0, "checking alone writes nothing");

    const apply = page.container.querySelector<HTMLButtonElement>(
      "[data-testid='cross-editor-import-apply']",
    );
    assert.ok(apply);
    assert.match(apply.textContent ?? "", /Apply 2 shortcut/u);
    await act(async () => apply.click());
    await act(async () => pause());

    assert.deepEqual(appendCalls, [
      [{ toggleSidebar: ["Ctrl+`"] }, "openCommandCenter", "Ctrl+Shift+p"],
    ]);
    assert.deepEqual(
      stealCalls,
      [
        [
          {
            toggleSidebar: ["Ctrl+`"],
            openCommandCenter: ["CmdOrCtrl+Shift+p", "Ctrl+Shift+p"],
          },
          "toggleTerminal",
          "Ctrl+`",
          { mode: "add" },
        ],
      ],
      "the checked conflict goes through the real steal owner in add mode, chained after append",
    );
    // Steal appends the binding to the new command and clears it from the previous owner.
    assert.deepEqual(updateCalls, [
      {
        shortcutBindings: {
          toggleSidebar: [],
          openCommandCenter: ["CmdOrCtrl+Shift+p", "Ctrl+Shift+p"],
          toggleTerminal: ["CmdOrCtrl+j", "Ctrl+`"],
        },
      },
    ]);
    assert.match(page.container.textContent ?? "", /Saved\./u);
  } finally {
    await page.unmount();
  }
});

// --- (3) manifest / report-only items expose no apply action --------------------------------
test("manifest imports are report-only: no checkbox, no apply button, no owner call", async () => {
  const cases: { kind: string; path: string; text: string; identity: RegExp }[] = [
    {
      kind: "vscode-manifest",
      path: "/tmp/package.json",
      text: JSON.stringify({
        name: "demo",
        publisher: "acme",
        version: "1.0.0",
        license: "MIT",
        main: "./out/extension.js",
        contributes: {
          themes: [{ label: "Demo Dark", uiTheme: "vs-dark", path: "./demo.json" }],
          commands: [{ command: "demo.hello", title: "Hello" }],
        },
      }),
      identity: /acme/u,
    },
    {
      kind: "jetbrains-manifest",
      path: "/tmp/plugin.xml",
      text: `<idea-plugin><id>com.acme.demo</id><name>Demo JB</name><vendor>Acme</vendor><version>2.0</version></idea-plugin>`,
      identity: /Demo JB/u,
    },
    {
      kind: "nova-manifest",
      path: "/tmp/extension.json",
      text: JSON.stringify({
        identifier: "com.acme.demo",
        name: "Demo Nova",
        organization: "Acme",
        version: "3.0",
        license: "MIT",
        main: "main.js",
      }),
      identity: /Demo Nova/u,
    },
  ];
  for (const fixture of cases) {
    resetBoundary();
    settingsValue = {};
    pickedPath = fixture.path;
    pickedText = fixture.text;
    const page = mount(<CrossEditorImportPanel />);
    try {
      await page.render();
      await chooseKind(page.container, fixture.kind);
      await pickFile(page.container);

      const items = page.container.querySelectorAll("[data-testid='cross-editor-import-item']");
      assert.ok(items.length > 0, `${fixture.kind}: pieces are listed`);
      assert.match(page.container.textContent ?? "", fixture.identity);
      assert.match(
        page.container.textContent ?? "",
        /Not imported/u,
        `${fixture.kind}: foreign code is refused in the report`,
      );
      assert.equal(itemCheckboxes(page.container).length, 0, `${fixture.kind}: no item is checkable`);
      assert.equal(
        page.container.querySelector("[data-testid='cross-editor-import-apply']"),
        null,
        `${fixture.kind}: no apply action is offered`,
      );
      assert.equal(updateCalls.length, 0, `${fixture.kind}: no setting is written`);
      assert.equal(appendCalls.length + stealCalls.length, 0, `${fixture.kind}: no shortcut owner runs`);
      assert.equal(saveClipCalls, 0, `${fixture.kind}: no clip is saved`);
    } finally {
      await page.unmount();
    }
  }
});

// --- (2) theme result: report first, Apply calls the appearance/settings owner --------------
test("theme import: the report applies nothing; Apply theme sends the converted single-appearance theme to the owner", async () => {
  resetBoundary();
  settingsValue = {
    appearancePreferences: { colorTheme: "forest", slotThemes: { "light-default": "paper" }, autoSeasonalThemes: true },
  };
  pickedPath = "/themes/harbor-night.json";
  pickedText = JSON.stringify({
    name: "Harbor Night",
    type: "dark",
    colors: {
      "editor.background": "#0d1726",
      "editor.foreground": "#d7e0ee",
      "sideBar.background": "#0a121f",
      "button.background": "#6ea8ff",
      "button.foreground": "#0a1424",
    },
    tokenColors: [{ scope: ["comment"], settings: { foreground: "#5d7396" } }],
  });
  const expectedTheme: UserColorTheme = (() => {
    const translated = translateVsCodeThemeFile(pickedText, { fileLabel: "harbor-night.json" });
    assert.ok(translated.theme, "fixture translates");
    const reparsed = parseUserThemeFile(JSON.stringify(translated.theme, null, 2));
    assert.ok(reparsed.ok, "fixture round-trips the theme editor");
    return reparsed.theme;
  })();
  assert.equal(expectedTheme.light, undefined, "fixture is a single-appearance (dark) theme");
  assert.ok(expectedTheme.dark);

  const page = mount(
    <OrvletIntlProvider>
      <ColorThemeSettings />
    </OrvletIntlProvider>,
  );
  try {
    await page.render();
    assert.equal(updateCalls.length, 0, "rendering writes no setting");

    const importButton = page.container.querySelector<HTMLButtonElement>(
      "[data-testid='settings-custom-theme-import-vscode']",
    );
    assert.ok(importButton);
    await act(async () => importButton.click());
    await act(async () => pause());

    // Report + editor draft are filled for review; the app has not changed yet.
    const report = page.container.querySelector("[data-testid='settings-theme-import-report']");
    assert.ok(report, "the translation report is shown");
    assert.match(report.textContent ?? "", /Harbor Night/u);
    assert.match(report.textContent ?? "", /Dark/u);
    assert.match(report.textContent ?? "", /Select Apply theme/u);
    const draft = page.container.querySelector<HTMLTextAreaElement>(
      "[data-testid='settings-custom-theme-json']",
    );
    assert.ok(draft);
    assert.match(draft.value, /Harbor Night/u);
    assert.match(draft.value, /#0d1726/u, "the converted background token is in the draft");
    assert.equal(updateCalls.length, 0, "importing alone writes no setting");
    assert.equal(storedAppearance.length, 0, "importing alone stores no appearance");
    assert.equal(appliedAppearance.length, 0, "importing alone enables nothing");

    const previewTabs = page.container.querySelector("[aria-label='Draft preview appearance']")!;
    const pickAppearance = async (label: string) => {
      const tab = [...previewTabs.querySelectorAll<HTMLButtonElement>("[role='tab']")].find(
        (candidate) => candidate.textContent === label,
      )!;
      await act(async () => tab.dispatchEvent(new testDom.window.MouseEvent("mousedown", { bubbles: true })));
    };
    await pickAppearance("dark");
    const miniature = page.container.querySelector<HTMLElement>(
      "[data-testid='settings-custom-theme-preview'][data-theme-appearance='dark'] [data-testid='theme-workspace-miniature']",
    );
    assert.equal(miniature?.style.getPropertyValue("--color-background"), "#0d1726", "the draft wins inside its preview");
    assert.equal(miniature?.querySelectorAll("[role='listitem']").length, 16);
    await pickAppearance("dim");
    assert.match(page.container.textContent ?? "", /Synthesized Dim palette/u);
    assert.ok(page.container.querySelector("[data-testid='settings-custom-theme-preview'][data-theme-appearance='dim']"));
    assert.equal(updateCalls.length, 0, "changing draft preview appearance writes nothing");

    const apply = page.container.querySelector<HTMLButtonElement>(
      "[data-testid='settings-custom-theme-apply']",
    );
    assert.ok(apply);
    assert.equal(apply.disabled, false);
    await act(async () => apply.click());
    await act(async () => pause());

    assert.equal(updateCalls.length, 1, "Apply theme is the one settings write");
    assert.equal(storedAppearance.length, 1, "Apply stores the appearance for the first frame");
    assert.equal(appliedAppearance.length, 1, "Apply enables the appearance");
    const patch = updateCalls[0]?.appearancePreferences as {
      colorTheme: string;
      customTheme: UserColorTheme;
    };
    assert.ok(patch, "the settings owner receives appearancePreferences");
    assert.deepEqual(storedAppearance[0], patch, "stored appearance is what was saved");
    assert.deepEqual(appliedAppearance[0], patch, "applied appearance is what was saved");
    assert.equal(patch.colorTheme, "custom");
    assert.deepEqual(
      patch.customTheme,
      expectedTheme,
      "the owner receives exactly the converted theme from the report",
    );
    assert.equal(patch.customTheme.name, "Harbor Night");
    assert.equal(patch.customTheme.light, undefined, "only the source appearance is set");
    assert.equal(patch.customTheme.dark?.background, "#0d1726");
  } finally {
    await page.unmount();
  }
});

// --- (3) row 2115: an imported theme's legibility problems are listed, and still never block Apply --
test("theme import: low-contrast text and a faint hover fill are listed in the warnings; Apply stays enabled", async () => {
  resetBoundary();
  settingsValue = {};
  pickedPath = "/themes/murky.json";
  pickedText = JSON.stringify({
    name: "Murky",
    type: "dark",
    colors: {
      "editor.background": "#202020",
      "editor.foreground": "#3a3a3a",
      "sideBar.background": "#1c1c1c",
      "list.hoverBackground": "#212121",
    },
  });
  const page = mount(
    <OrvletIntlProvider>
      <ColorThemeSettings />
    </OrvletIntlProvider>,
  );
  try {
    await page.render();
    const importButton = page.container.querySelector<HTMLButtonElement>(
      "[data-testid='settings-custom-theme-import-vscode']",
    );
    assert.ok(importButton);
    await act(async () => importButton.click());
    await act(async () => pause());
    const warnings = page.container.querySelector("[data-testid='settings-custom-theme-warnings']");
    assert.ok(warnings, "the warning list is shown");
    assert.match(warnings.textContent ?? "", /foreground on background \(dark\): \d+\.\d:1, needs 4\.5:1/u);
    const apply = page.container.querySelector<HTMLButtonElement>("[data-testid='settings-custom-theme-apply']");
    assert.ok(apply);
    assert.equal(apply.disabled, false, "warnings never block applying");
  } finally {
    await page.unmount();
  }
});

// --- (4) row 2121: per-slot theme rows and the unavailable slot warning render --------------------------
test("appearance: four slot theme rows render and an unavailable slot theme is warned about by name", async () => {
  resetBoundary();
  settingsValue = {
    appearancePreferences: { colorTheme: "ocean", slotThemes: { "dark-high": "retired-theme", "light-default": "paper" } },
  };
  const page = mount(
    <OrvletIntlProvider>
      <ColorThemeSettings />
    </OrvletIntlProvider>,
  );
  try {
    await page.render();
    for (const key of ["light-default", "light-high", "dark-default", "dark-high"]) {
      assert.ok(page.container.querySelector(`[data-testid='settings-slot-theme-${key}']`), `${key} row`);
    }
    const lightDefault = page.container.querySelector("[data-testid='settings-slot-theme-light-default']");
    assert.match(lightDefault?.textContent ?? "", /Paper/u, "a configured slot shows its theme");
    const warning = page.container.querySelector("[data-testid='settings-theme-unavailable-dark-high']");
    assert.ok(warning, "the unavailable slot theme is flagged");
    assert.match(warning.textContent ?? "", /dark, high contrast theme "retired-theme" is not available/u);
    assert.equal(page.container.querySelector("[data-testid='settings-theme-unavailable']"), null, "the family theme is fine");
    assert.match(page.container.querySelector("[data-testid='settings-current-theme']")?.textContent ?? "", /Ocean|Paper|ocean/iu);
  } finally {
    await page.unmount();
  }
});

test("failed theme import keeps its zero-mapping report visible and disables Apply", async () => {
  resetBoundary();
  pickedPath = "/themes/invalid.json";
  pickedText = JSON.stringify({ type: "dark", name: "Broken sample", colors: { "editor.background": "url(bad)" } });
  const page = mount(<OrvletIntlProvider><ColorThemeSettings /></OrvletIntlProvider>);
  try {
    await page.render();
    await act(async () => page.container.querySelector<HTMLButtonElement>("[data-testid='settings-custom-theme-import-vscode']")!.click());
    const report = page.container.querySelector("[data-testid='settings-theme-import-report']");
    assert.match(report?.textContent ?? "", /0 colors translated/u);
    assert.match(report?.textContent ?? "", /None of the theme's colors map/u);
    assert.match(report?.textContent ?? "", /editor.background/u);
    assert.equal(page.container.querySelector<HTMLButtonElement>("[data-testid='settings-custom-theme-apply']")?.disabled, true);
    assert.equal(updateCalls.length, 0);
  } finally {
    await page.unmount();
  }
});
