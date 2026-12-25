// specs/computer-use.md, "Composer entry": a supported local workspace with Computer Use off shows a
// muted "off" chip that only opens Settings → Computer Use; turning the popover switch on shows the
// needs-permission note at once. Real macOS permission behaviour is not exercised here. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/computerUseOffChip.discoverability.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor, ISettingService } from "@orvlet/services";
import type { AppSettings, AppSettingsPatch, ComputerUseStatus, IPlatformService } from "@orvlet/shared";
import { ServiceProvider } from "@/hooks/useServices.js";
import { PlatformProvider } from "@/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { V4ComposerComputerUseEntry, resolveComputerUseComposerState } from "../src/v4/composer/V4ComposerComputerUseEntry.js";
import { V4ComposerToolSettings } from "../src/v4/composer/V4ComposerToolSettings.js";
import { COMPOSER_COLLAPSE_PRIORITY } from "../src/prompt-editor/composerCollapsePriority.js";

const SECTION_INTENT_KEY = "orvlet-settings-section-intent";

const status = (accessibility: boolean | null): ComputerUseStatus =>
  ({ supported: true, accessibility, screenRecording: true, activeApp: null, stopShortcut: "⌃⌥⌘." }) as ComputerUseStatus;

test("resolver: off (not hidden) for a supported local workspace with the setting off", () => {
  const base = { supported: true, enabled: false, remote: false, accessibility: true, activeApp: null };
  assert.equal(resolveComputerUseComposerState(base), "off");
  assert.equal(resolveComputerUseComposerState({ ...base, remote: true }), "hidden");
  assert.equal(resolveComputerUseComposerState({ ...base, supported: false }), "hidden");
  assert.ok(
    Object.values(COMPOSER_COLLAPSE_PRIORITY).every((value) => value >= COMPOSER_COLLAPSE_PRIORITY.computerUseOff),
    "the off chip collapses first",
  );
});

function harness(initial: Partial<AppSettings>, accessibility: boolean | null) {
  const settings = { ...initial } as AppSettings;
  const patches: AppSettingsPatch[] = [];
  const settingService = {
    get: async () => ({ ...settings }),
    update: async (patch: AppSettingsPatch) => {
      patches.push(patch);
      Object.assign(settings, patch);
    },
  } as unknown as ISettingService;
  const services = { settingService, broadcastService: { send: async () => {} } } as unknown as IServiceAccessor;
  const platform = {
    syncAppSettings: () => {},
    getComputerUseStatus: async () => status(accessibility),
  } as unknown as IPlatformService;
  return { settings, patches, services, platform };
}

async function mount(t: TestContext, ui: ReturnType<typeof harness>, element: React.ReactElement) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <TooltipProvider>
          <PlatformProvider platform={ui.platform}>
            <ServiceProvider services={ui.services}>{element}</ServiceProvider>
          </PlatformProvider>
        </TooltipProvider>
      </OrvletIntlProvider>,
    ),
  );
  // Let the settings and status reads resolve.
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  return container;
}

test("clicking the off chip only sets the settings intent; the setting stays off", async (t) => {
  testDom.window.sessionStorage.removeItem(SECTION_INTENT_KEY);
  const ui = harness({ computerUseEnabled: false }, true);
  const container = await mount(t, ui, <V4ComposerComputerUseEntry workspaceIdentity="/work/a" />);
  const chip = container.querySelector<HTMLButtonElement>('[data-testid="v4-composer-computer-use"]');
  assert.ok(chip, "the off chip renders");
  assert.equal(chip.dataset.computerUseState, "off");
  assert.equal(chip.dataset.composerCollapsePriority, String(COMPOSER_COLLAPSE_PRIORITY.computerUseOff));
  assert.match(chip.textContent ?? "", /Computer Use: off/u);
  await act(async () => chip.click());
  assert.equal(testDom.window.sessionStorage.getItem(SECTION_INTENT_KEY), "computerUse");
  assert.deepEqual(ui.patches, [], "no setting was written");
  assert.equal(ui.settings.computerUseEnabled, false);
});

test("a remote workspace shows no chip", async (t) => {
  const ui = harness({ computerUseEnabled: false }, true);
  const container = await mount(t, ui, <V4ComposerComputerUseEntry workspaceIdentity="remote:docker:box:/work/a" />);
  // Booleans only: a failing assertion on an element would inspect the whole JSDOM tree.
  assert.ok(container.querySelector('[data-testid="v4-composer-computer-use"]') === null, "no chip for a remote workspace");
});

test("turning the popover switch on shows needs-permission at once with Open settings", async (t) => {
  testDom.window.sessionStorage.removeItem(SECTION_INTENT_KEY);
  const ui = harness({ computerUseEnabled: false }, false);
  const container = await mount(t, ui, <V4ComposerToolSettings />);
  const trigger = container.querySelector<HTMLButtonElement>('[data-testid="composer-tool-settings"]');
  assert.ok(trigger);
  await act(async () => trigger.click());
  const doc = testDom.window.document;
  assert.ok(doc.querySelector('[data-testid="composer-tool-computerUse-needs-permission"]') === null, "no note while off");
  const toggle = doc.querySelector<HTMLInputElement>('[data-testid="composer-tool-computerUse"]');
  assert.ok(toggle);
  await act(async () => toggle.click());
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
  });
  assert.deepEqual(ui.patches, [{ computerUseEnabled: true }]);
  const note = doc.querySelector('[data-testid="composer-tool-computerUse-needs-permission"]');
  assert.ok(note, "needs-permission shows right after the switch is turned on");
  const link = doc.querySelector<HTMLButtonElement>('[data-testid="composer-tool-computerUse-open-settings"]');
  assert.ok(link);
  await act(async () => link.click());
  assert.equal(doc.defaultView?.sessionStorage.getItem(SECTION_INTENT_KEY), "computerUse");
  assert.deepEqual(ui.patches, [{ computerUseEnabled: true }], "the link writes no setting");
});
