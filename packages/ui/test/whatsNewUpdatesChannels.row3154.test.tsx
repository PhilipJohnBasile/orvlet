// specs/manual-in-app-updates.md: channel changes clear channel-scoped state, and installation is
// confirmed only after the current impact summary is shown.
import "./domGlobals.js";
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after, mock, type TestContext } from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { UpdateCheckResult, UpdateDownloadResult, UpdateFeedChannel } from "@orvlet/shared/release-feed";
import { TID_UPDATES_CHANNEL, TID_UPDATES_CHECK, TID_UPDATES_DOWNLOAD, WhatsNewUpdatesRows } from "../src/settings/WhatsNewUpdatesRows.js";
import { TID_UPDATE_INSTALL } from "../src/settings/UpdateInstallDialog.js";

const available: Extract<UpdateCheckResult, { status: "available" }> = {
  status: "available",
  currentVersion: "1.0.0",
  checkedAt: "2026-10-30T00:00:00.000Z",
  version: "2.0.0",
  publishedAt: "2026-10-30",
  size: 128,
  fileName: "Orvlet-2.0.0-arm64.dmg",
};

interface MountOptions {
  channel?: UpdateFeedChannel;
  check?: (channel: UpdateFeedChannel) => Promise<UpdateCheckResult>;
  download?: (channel: UpdateFeedChannel) => Promise<UpdateDownloadResult>;
}

async function mount(t: TestContext, options: MountOptions = {}) {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const calls: string[] = [];
  const channelChanges: UpdateFeedChannel[] = [];
  const channelSetting = { updateChannel: options.channel ?? "stable" };
  const platform = {
    checkForUpdates: async (channel: UpdateFeedChannel): Promise<UpdateCheckResult> => {
      calls.push(`check:${channel}`);
      return options.check?.(channel) ?? available;
    },
    downloadUpdate: async (channel: UpdateFeedChannel): Promise<UpdateDownloadResult> => {
      calls.push(`download:${channel}`);
      return options.download?.(channel) ?? { ok: true, path: "/downloads/orvlet.dmg", version: "2.0.0" };
    },
    revealDownloadedUpdate: async () => ({ ok: true as const }),
    openDownloadedUpdate: async () => ({ ok: true as const }),
    installDownloadedUpdate: async () => {
      calls.push("install");
      return { ok: true as const };
    },
  };
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  let setControlledChannel: (channel: UpdateFeedChannel) => void = () => {};
  function ControlledUpdatesRows() {
    const [channel, setChannel] = useState<UpdateFeedChannel>(options.channel ?? "stable");
    setControlledChannel = setChannel;
    return (
      <WhatsNewUpdatesRows
        platform={platform}
        channel={channel}
        onChannelChange={(next) => {
          channelChanges.push(next);
          channelSetting.updateChannel = next;
          setChannel(next);
        }}
        onOpenReleases={() => {}}
      />
    );
  }
  await act(async () => root.render(<ControlledUpdatesRows />));
  const click = async (element: Element | null) => {
    assert.ok(element);
    await act(async () => {
      (element as HTMLElement).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const setChannel = async (channel: UpdateFeedChannel) => {
    await act(async () => {
      setControlledChannel(channel);
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  return { calls, channelChanges, channelSetting, click, setChannel, container };
}

after(() => testDom.window.close());

test("mounting the updates rows performs no check, download, or install", async (t) => {
  const view = await mount(t);
  assert.deepEqual(view.calls, []);
  assert.equal(view.container.querySelector(`[data-testid="${TID_UPDATES_CHECK}"]`)?.textContent?.trim(), "Check for updates");
  assert.equal([...view.container.querySelectorAll("button")].some((button) => button.textContent?.includes("Install & Restart")), false);
});

test("Preview is disabled and a persisted Preview setting cannot check or install", async (t) => {
  const view = await mount(t, { channel: "preview" });
  const select = view.container.querySelector(`[data-testid="${TID_UPDATES_CHANNEL}"]`);
  assert.match(select?.textContent ?? "", /Preview/u);
  await view.click(select);
  const previewOption = [...testDom.window.document.querySelectorAll('[role="option"]')]
    .find((option) => option.textContent?.includes("Preview")) ?? null;
  assert.ok(previewOption);
  assert.equal(previewOption.getAttribute("aria-disabled"), "true");
  assert.match(view.container.textContent ?? "", /Preview is not configured/u);

  const check = view.container.querySelector<HTMLButtonElement>(`[data-testid="${TID_UPDATES_CHECK}"]`);
  assert.equal(check?.disabled, true);
  assert.equal(view.container.querySelector(`[data-testid="${TID_UPDATE_INSTALL}"]`), null);
  assert.deepEqual(view.calls, []);
});

test("a downloaded update shows impact before the install action and requires confirmation", async (t) => {
  const view = await mount(t);
  await view.click(view.container.querySelector(`[data-testid="${TID_UPDATES_CHECK}"]`));
  await view.click(view.container.querySelector(`[data-testid="${TID_UPDATES_DOWNLOAD}"]`));

  const impactHeading = [...view.container.querySelectorAll("h3")]
    .find((heading) => heading.textContent?.includes("Connected SSH hosts")) ?? null;
  const install = view.container.querySelector(`[data-testid="${TID_UPDATE_INSTALL}"]`);
  assert.ok(impactHeading);
  assert.ok(install);
  assert.ok(impactHeading.compareDocumentPosition(install) & Node.DOCUMENT_POSITION_FOLLOWING);

  await view.click(install);
  assert.ok(testDom.window.document.querySelector('[data-testid="settings-update-install-confirmation"]'));
  assert.deepEqual(view.calls, ["check:stable", "download:stable"]);
  const confirm = [...testDom.window.document.querySelectorAll('[data-slot="alert-dialog-action"]')]
    .find((button) => button.textContent?.includes("Install & Restart")) ?? null;
  await view.click(confirm);
  assert.deepEqual(view.calls, ["check:stable", "download:stable", "install"]);
});

test("switching channel after download clears the downloaded UI and install action", async (t) => {
  const view = await mount(t);
  await view.click(view.container.querySelector(`[data-testid="${TID_UPDATES_CHECK}"]`));
  await view.click(view.container.querySelector(`[data-testid="${TID_UPDATES_DOWNLOAD}"]`));
  assert.ok(view.container.querySelector(`[data-testid="${TID_UPDATE_INSTALL}"]`));

  await view.setChannel("preview");
  assert.equal(view.container.querySelector(`[data-testid="${TID_UPDATE_INSTALL}"]`), null);
  assert.equal(view.container.querySelector(`[data-testid="${TID_UPDATES_DOWNLOAD}"]`), null);
  assert.equal(view.container.querySelector('[data-testid="settings-update-install-confirmation"]'), null);
  assert.match(view.container.textContent ?? "", /Preview is not configured/u);
});

test("an in-flight Stable check cannot offer a download after switching channels", async (t) => {
  let finishCheck!: (result: UpdateCheckResult) => void;
  const view = await mount(t, {
    check: () => new Promise((resolve) => {
      finishCheck = resolve;
    }),
  });
  await view.click(view.container.querySelector(`[data-testid="${TID_UPDATES_CHECK}"]`));
  await view.setChannel("preview");

  await act(async () => {
    finishCheck(available);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(view.container.querySelector(`[data-testid="${TID_UPDATES_DOWNLOAD}"]`), null);
  assert.match(view.container.textContent ?? "", /Preview is not configured/u);
  assert.deepEqual(view.calls, ["check:stable"]);
});

test("an in-flight Stable download cannot repopulate state after switching to Preview", async (t) => {
  let finishDownload!: (result: UpdateDownloadResult) => void;
  const view = await mount(t, {
    download: () => new Promise((resolve) => {
      finishDownload = resolve;
    }),
  });
  await view.click(view.container.querySelector(`[data-testid="${TID_UPDATES_CHECK}"]`));
  await view.click(view.container.querySelector(`[data-testid="${TID_UPDATES_DOWNLOAD}"]`));
  await view.setChannel("preview");

  await act(async () => {
    finishDownload({ ok: true, path: "/downloads/stable.dmg", version: "2.0.0" });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.equal(view.container.querySelector(`[data-testid="${TID_UPDATE_INSTALL}"]`), null);
  assert.equal(view.container.querySelector(`[data-testid="${TID_UPDATES_DOWNLOAD}"]`), null);
  assert.deepEqual(view.calls, ["check:stable", "download:stable"]);
});

const savedSettings = {
  current: { updateChannel: "preview" as UpdateFeedChannel },
  updates: [] as Array<Record<string, unknown>>,
};
const sectionPlatform = {
  getWhatsNew: async () => ({
    version: "1.0.0",
    commit: "abc",
    buildTime: "today",
    electronVersion: "1",
    chromiumVersion: "1",
    nodeVersion: "1",
  }),
  openExternal: async () => {},
};

mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    useSettings: () => ({
      settings: savedSettings.current,
      update: async (patch: Record<string, unknown>) => {
        savedSettings.updates.push(patch);
        Object.assign(savedSettings.current, patch);
      },
    }),
    useOptionalSettingsSnapshot: () => savedSettings.current,
    useOptionalSettingsUpdate: () => async () => {},
    useRecentProjects: () => ({ recentProjects: [], loading: false, addProject: async () => {} }),
  },
});
mock.module(new URL("../src/hooks/usePlatform.tsx", import.meta.url), {
  namedExports: {
    PlatformProvider: ({ children }: { children: React.ReactNode }) => children,
    usePlatform: () => sectionPlatform,
    useOptionalPlatform: () => sectionPlatform,
  },
});
mock.module(new URL("../src/store/StoreProvider.tsx", import.meta.url), {
  namedExports: {
    useOrvletStore: (selector: (state: { theme: null; codePreviewSettings: null }) => unknown) =>
      selector({ theme: null, codePreviewSettings: null }),
  },
});
mock.module(new URL("../src/settings/OpenSourceLicensesSection.tsx", import.meta.url), {
  namedExports: { OpenSourceLicensesSection: () => null },
});
const { WhatsNewSection } = await import("../src/settings/WhatsNewSection.js");

test("selecting Stable from a saved unconfigured Preview setting uses the settings save path", async (t) => {
  savedSettings.current = { updateChannel: "preview" };
  savedSettings.updates = [];
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await act(async () => {
    root.render(<WhatsNewSection />);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => new Promise((resolve) => setTimeout(resolve, 0)));
  await act(async () => {
    container.querySelector(`[data-testid="${TID_UPDATES_CHANNEL}"]`)?.dispatchEvent(
      new testDom.window.MouseEvent("click", { bubbles: true }),
    );
  });
  const stableOption = [...testDom.window.document.querySelectorAll('[role="option"]')]
    .find((option) => option.textContent?.trim() === "Stable") ?? null;
  assert.ok(stableOption);
  await act(async () => {
    stableOption.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  assert.deepEqual(savedSettings.updates, [{ updateChannel: "stable" }]);
  assert.equal(savedSettings.current.updateChannel, "stable");
});
