// Run with (from packages/ui): node --import tsx --experimental-test-module-mocks --test test/browserProfileImportSettings.row3215.test.tsx
// Row 3215 (specs/browser-use.md, "Browser profile import"): Settings → Browser exposes real source
// dropdown interaction (Chromium, Safari, Firefox on macOS; Safari hidden on Linux/Windows), macOS
// Full Disk Access guidance + System Settings shortcut, explicit Windows limitation, accurate
// partitioned-cookie confirmation wording, and partitioned cookie skip reporting.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type {
  BrowserCookieImportSource,
  BrowserDataImportRequest,
  ChromeBrowserDataImportResult,
  IPlatformService,
  PrivacySettingsPane,
} from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import enUSMessages from "../src/i18n/locales/en-US.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { BrowserSettingsSection } from "../src/settings/BrowserSettingsSection.js";
import { formatImportSummary } from "../src/settings/browserImportSummary.js";

// Radix Select scrolls its active option into view, which JSDOM does not implement by default.
testDom.window.HTMLElement.prototype.scrollIntoView = () => {};

function createTestServices(): IServiceAccessor {
  const settingService = {
    get: async () => ({}),
    update: async () => ({}),
    subscribe: () => () => undefined,
  };
  return new Proxy(
    { settingService, systemService: { getCommandSandboxSettings: async () => ({ managedRequirements: null }) } },
    {
      get(target, prop) {
        if (prop in target) return Reflect.get(target, prop);
        return {};
      },
    },
  ) as unknown as IServiceAccessor;
}

function formatMessage(
  descriptor: { id: string },
  values?: Record<string, string | number>,
): string {
  const template = (enUSMessages as Record<string, string>)[descriptor.id] ?? descriptor.id;
  if (!values) return template;
  return template.replace(/\{(\w+)\}/gu, (_, key: string) => String(values[key] ?? ""));
}

async function openSourceDropdown(container: HTMLElement): Promise<HTMLElement[]> {
  const trigger = container.querySelector<HTMLButtonElement>(
    '[data-testid="browser-import-source-select"]',
  );
  assert.ok(trigger, "source select combobox trigger is rendered");
  await act(async () => {
    trigger.dispatchEvent(
      new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
  });
  return [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')];
}

async function selectSourceFromDropdown(
  container: HTMLElement,
  source: BrowserCookieImportSource,
): Promise<void> {
  await openSourceDropdown(container);
  const option = testDom.window.document.querySelector<HTMLElement>(
    `[data-testid="browser-import-source-option-${source}"]`,
  );
  assert.ok(option, `dropdown option for ${source} is rendered`);
  await act(async () => {
    option.dispatchEvent(
      new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
    );
  });
}

async function mountBrowserSettings(options: {
  hostPlatform: string;
  importImpl?: (request?: BrowserDataImportRequest) => Promise<ChromeBrowserDataImportResult>;
  onOpenPrivacy?: (pane?: PrivacySettingsPane) => Promise<void>;
}) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const platform: Partial<IPlatformService> = {
    selectDirectory: async () => null,
    selectFile: async () => null,
    clearEmbeddedBrowserData: async () => ({ success: true }),
    importChromeBrowserData:
      options.importImpl ??
      (async (req) => ({
        success: true,
        source: req?.source ?? "chromium",
        cookies: { imported: 4, skipped: 2, failed: 0, partitionedSkipped: 2 },
        localStorage: {
          originsImported: 0,
          entriesImported: 0,
          originsSkipped: 0,
          originsFailed: 0,
        },
      })),
    ...(options.onOpenPrivacy
      ? { openPrivacyAndSecuritySettings: options.onOpenPrivacy }
      : {}),
  };

  await act(async () => {
    root.render(
      <OrvletIntlProvider>
        <ServiceProvider services={createTestServices()}>
          <PlatformProvider platform={platform as IPlatformService}>
            <TabStoreProvider>
              <BrowserSettingsSection
                isDesktop
                isMacDesktop={options.hostPlatform === "darwin"}
                hostPlatform={options.hostPlatform}
              />
            </TabStoreProvider>
          </PlatformProvider>
        </ServiceProvider>
      </OrvletIntlProvider>,
    );
  });

  return {
    container,
    unmount: () => act(async () => root.unmount()),
  };
}

test("macOS source dropdown interactively switches between Chromium, Safari, and Firefox, confirms wording, and reports partitionedSkipped", async () => {
  const requests: Array<BrowserDataImportRequest | undefined> = [];
  const { container, unmount } = await mountBrowserSettings({
    hostPlatform: "darwin",
    importImpl: async (req) => {
      requests.push(req);
      const source = req?.source ?? "chromium";
      return {
        success: true,
        source,
        cookies: { imported: 5, skipped: 3, failed: 0, partitionedSkipped: 3 },
        localStorage: {
          originsImported: source === "chromium" ? 1 : 0,
          entriesImported: source === "chromium" ? 2 : 0,
          originsSkipped: 0,
          originsFailed: 0,
        },
      };
    },
  });

  try {
    for (const source of ["safari", "firefox", "chromium"] as const) {
      await selectSourceFromDropdown(container, source);

      const importBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="browser-import-action-button"]',
      )!;
      assert.equal(importBtn.disabled, false);

      const priorCount = requests.length;
      await act(async () => {
        importBtn.click();
      });
      assert.equal(requests.length, priorCount, "clicking Import opens confirmation dialog first");

      const dialogText = testDom.window.document.body.textContent ?? "";
      assert.match(
        dialogText,
        /Passwords are never read or imported, and partitioned cookies are never decrypted or imported\./u,
      );
      assert.doesNotMatch(dialogText, /partitioned cookies are never read/u);

      const confirmLabel = enUSMessages["settings.browser.import.confirmAction"];
      const confirmBtn = [
        ...testDom.window.document.querySelectorAll<HTMLButtonElement>("button"),
      ].find((btn) => btn.textContent?.trim() === confirmLabel);
      assert.ok(confirmBtn, "confirmation dialog renders confirm action button");

      await act(async () => {
        confirmBtn.click();
      });

      assert.deepEqual(requests.at(-1), { source });
      const summary =
        container.querySelector('[data-testid="browser-import-summary"]')?.textContent ?? "";
      assert.match(summary, /Imported 5 cookies/u);
      assert.match(summary, /3 partitioned cookies skipped/u);
    }
    assert.deepEqual(requests, [
      { source: "safari" },
      { source: "firefox" },
      { source: "chromium" },
    ]);
  } finally {
    await unmount();
  }
});

test("Linux hides Safari from the source dropdown while keeping Chromium and Firefox selectable", async () => {
  const requests: Array<BrowserDataImportRequest | undefined> = [];
  const { container, unmount } = await mountBrowserSettings({
    hostPlatform: "linux",
    importImpl: async (req) => {
      requests.push(req);
      return {
        success: true,
        source: req?.source ?? "chromium",
        cookies: { imported: 2, skipped: 0, failed: 0, partitionedSkipped: 0 },
        localStorage: {
          originsImported: 0,
          entriesImported: 0,
          originsSkipped: 0,
          originsFailed: 0,
        },
      };
    },
  });

  try {
    const options = await openSourceDropdown(container);
    const optionLabels = options.map((opt) => (opt.textContent ?? "").trim());
    assert.deepEqual(optionLabels, ["Chrome / Chromium", "Firefox"]);
    assert.equal(
      testDom.window.document.querySelector('[data-testid="browser-import-source-option-safari"]'),
      null,
      "Safari option is omitted on Linux",
    );

    const firefoxOption = testDom.window.document.querySelector<HTMLElement>(
      '[data-testid="browser-import-source-option-firefox"]',
    )!;
    await act(async () => {
      firefoxOption.dispatchEvent(
        new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
      );
    });

    assert.equal(
      container.querySelector('[data-testid="browser-import-fda-guidance"]'),
      null,
      "macOS Full Disk Access guidance is not shown on Linux",
    );

    const importBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="browser-import-action-button"]',
    )!;
    await act(async () => {
      importBtn.click();
    });
    const confirmLabel = enUSMessages["settings.browser.import.confirmAction"];
    const confirmBtn = [
      ...testDom.window.document.querySelectorAll<HTMLButtonElement>("button"),
    ].find((btn) => btn.textContent?.trim() === confirmLabel)!;
    await act(async () => {
      confirmBtn.click();
    });

    assert.deepEqual(requests, [{ source: "firefox" }]);
  } finally {
    await unmount();
  }
});

test("macOS Full Disk Access guidance appears when Safari or Firefox is selected via dropdown and opens Full Disk Access pane", async () => {
  const openedPanes: Array<PrivacySettingsPane | undefined> = [];
  const { container, unmount } = await mountBrowserSettings({
    hostPlatform: "darwin",
    onOpenPrivacy: async (pane) => void openedPanes.push(pane),
  });

  try {
    assert.equal(
      container.querySelector('[data-testid="browser-import-fda-guidance"]'),
      null,
      "default Chromium selection does not show Full Disk Access guidance",
    );

    for (const source of ["safari", "firefox"] as const) {
      await selectSourceFromDropdown(container, source);
      const guidance = container.querySelector('[data-testid="browser-import-fda-guidance"]');
      assert.ok(guidance, `${source} shows Full Disk Access guidance on macOS`);
      assert.match(guidance.textContent ?? "", /Full Disk Access/u);

      const openSettingsBtn = container.querySelector<HTMLButtonElement>(
        '[data-testid="browser-import-open-fda-settings"]',
      )!;
      await act(async () => {
        openSettingsBtn.click();
      });
    }

    assert.deepEqual(openedPanes, ["fullDiskAccess", "fullDiskAccess"]);
  } finally {
    await unmount();
  }
});

test("Windows host explicitly surfaces limitation and disables profile cookie import", async () => {
  const { container, unmount } = await mountBrowserSettings({
    hostPlatform: "win32",
  });
  try {
    const winNote = container.querySelector('[data-testid="browser-import-windows-limitation"]');
    assert.ok(winNote, "Windows limitation note is rendered");
    assert.match(winNote.textContent ?? "", /unavailable on Windows/u);
    assert.match(winNote.textContent ?? "", /DPAPI/u);

    const selectTrigger = container.querySelector<HTMLButtonElement>(
      '[data-testid="browser-import-source-select"]',
    )!;
    const importBtn = container.querySelector<HTMLButtonElement>(
      '[data-testid="browser-import-action-button"]',
    )!;
    assert.equal(selectTrigger.disabled, true);
    assert.equal(importBtn.disabled, true);
  } finally {
    await unmount();
  }
});

test("formatImportSummary covers Safari, Firefox, Full Disk Access, Windows limit, and partitionedSkipped", () => {
  const emptyLs = { originsImported: 0, entriesImported: 0, originsSkipped: 0, originsFailed: 0 };

  assert.match(
    formatImportSummary(
      {
        success: true,
        source: "safari",
        cookies: { imported: 7, skipped: 0, failed: 0, partitionedSkipped: 0 },
        localStorage: emptyLs,
      },
      formatMessage,
    ),
    /Imported 7 cookies from Safari/u,
  );

  assert.match(
    formatImportSummary(
      {
        success: true,
        source: "firefox",
        cookies: { imported: 3, skipped: 1, failed: 0, partitionedSkipped: 1 },
        localStorage: emptyLs,
      },
      formatMessage,
    ),
    /1 partitioned cookies skipped/u,
  );

  assert.match(
    formatImportSummary(
      {
        success: false,
        source: "safari",
        error: "browser_import_full_disk_access_required",
        cookies: { imported: 0, skipped: 0, failed: 0 },
        localStorage: emptyLs,
      },
      formatMessage,
    ),
    /Full Disk Access/u,
  );

  assert.match(
    formatImportSummary(
      {
        success: false,
        source: "chromium",
        error: "browser_import_windows_unsupported",
        cookies: { imported: 0, skipped: 0, failed: 0 },
        localStorage: emptyLs,
      },
      formatMessage,
    ),
    /not supported on Windows/u,
  );
});
