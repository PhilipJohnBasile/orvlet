// specs/prompt-suggestions.md, capability starters. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/capabilityStarterPrompts.discoverability.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, ISettingService } from "@orvlet/services";
import type { AppSettings, IPlatformService } from "@orvlet/shared";
import { ServiceProvider } from "@/hooks/useServices.js";
import { PlatformProvider } from "@/hooks/usePlatform.js";
import { ArtifactOpenerProvider } from "@/artifacts/ArtifactOpenerContext.js";
import { usePluginManagementStore } from "@/store/pluginManagementStore.js";
import { ProjectPromptSuggestions, emptyComposerChips } from "../src/v4/composer/ProjectPromptSuggestions.js";
import { CAPABILITY_STARTERS, STARTER_PROMPTS, starterPromptsFor } from "../src/v4/composer/starterPrompts.js";

const ids = (list: { id: string }[]) => list.map((item) => item.id);

test("the browser starter is absent while Browser Use is off", () => {
  assert.ok(!ids(starterPromptsFor({ browserUseEnabled: false, canvas: true, uncommittedChanges: 0 })).includes("browser"));
  assert.ok(ids(starterPromptsFor({ browserUseEnabled: true, canvas: false, uncommittedChanges: 0 })).includes("browser"));
});

test("the review starter is absent with zero uncommitted changes", () => {
  assert.ok(!ids(starterPromptsFor({ browserUseEnabled: true, canvas: true, uncommittedChanges: 0 })).includes("review"));
  assert.equal(starterPromptsFor({ browserUseEnabled: false, canvas: false, uncommittedChanges: 2 })[0]?.id, "review");
});

test("never more than four starters, and the generic ones fill what is left", () => {
  for (const browserUseEnabled of [false, true]) {
    for (const canvas of [false, true]) {
      for (const uncommittedChanges of [0, 5]) {
        const list = starterPromptsFor({ browserUseEnabled, canvas, uncommittedChanges });
        assert.ok(list.length <= 4 && list.length >= 3);
        assert.equal(new Set(ids(list)).size, list.length);
      }
    }
  }
  assert.deepEqual(
    starterPromptsFor({ browserUseEnabled: false, canvas: false, uncommittedChanges: 0 }).map((s) => s.label),
    [...STARTER_PROMPTS],
  );
  assert.deepEqual(ids(starterPromptsFor({ browserUseEnabled: true, canvas: true, uncommittedChanges: 1 })), [
    "review",
    "browser",
    "council",
    "generic-0",
  ]);
  assert.ok(!("design" in CAPABILITY_STARTERS), "no /design starter: starters show in a draft, where /design is refused");
  assert.equal(CAPABILITY_STARTERS.council.insert, "/council ");
});

test("specific chips keep their places; a project review chip replaces the review starter", () => {
  const starters = starterPromptsFor({ browserUseEnabled: true, canvas: true, uncommittedChanges: 3 });
  const chips = emptyComposerChips(["Review my 3 uncommitted changes and point out problems"], starters, 4);
  assert.deepEqual(ids(chips), ["Review my 3 uncommitted changes and point out problems", "browser", "council", "generic-0"]);
  assert.equal(emptyComposerChips(["a", "b", "c", "d"], starters, 4).length, 4);
  assert.deepEqual(ids(emptyComposerChips(["a", "b", "c", "d"], starters, 4)), ["a", "b", "c", "d"]);
});

function services(): IServiceAccessor {
  const settings = { appleConnectorsEnabled: [], promptSuggestions: { projectFiles: false, connectedApps: false } } as unknown as AppSettings;
  return {
    settingService: { get: async () => settings, update: async () => {} } as unknown as ISettingService,
    fileService: {
      checkFilesExist: async () => {
        throw new Error("project files are off");
      },
    },
    broadcastService: { send: async () => {} },
  } as unknown as IServiceAccessor;
}

async function mount(t: TestContext, onPick: (text: string) => void) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <PlatformProvider platform={{ syncAppSettings: () => {} } as unknown as IPlatformService}>
        <ServiceProvider services={services()}>
          <ArtifactOpenerProvider available taskId={null} workspacePath="/work/a" onOpen={() => {}}>
            <ProjectPromptSuggestions workspacePath="/work/a" uncommittedChanges={0} onPick={onPick} />
          </ArtifactOpenerProvider>
        </ServiceProvider>
      </PlatformProvider>,
    ),
  );
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return container;
}

test("mounted: chips follow local state and picking one only inserts its text", async (t) => {
  const before = usePluginManagementStore.getState().plugins;
  t.after(() => usePluginManagementStore.setState({ plugins: before }));
  usePluginManagementStore.setState({
    plugins: [{ id: "browser-use@orvlet-plugins-official", enabled: true }] as never,
  });
  const picked: string[] = [];
  const container = await mount(t, (text) => picked.push(text));
  const buttons = [...container.querySelectorAll<HTMLButtonElement>("[data-testid=project-prompt-suggestions] button")];
  assert.deepEqual(
    buttons.map((button) => button.dataset.starterId),
    ["browser", "council", "generic-0", "generic-1"],
    "no review starter with zero changes",
  );
  const pluginsBefore = usePluginManagementStore.getState().plugins;
  const council = buttons.find((button) => button.dataset.starterId === "council");
  await act(async () => council?.click());
  assert.deepEqual(picked, ["/council "]);
  assert.equal(usePluginManagementStore.getState().plugins, pluginsBefore, "picking changes no plugin state");
});
