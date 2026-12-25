// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/whatsNewUpdatesFileActions.row829.test.tsx
// specs/manual-in-app-updates.md: the mounted Updates rows. Show in Finder and Open disk image go to
// Main, which verifies the saved file again; a refusal brings back Download with Main's reason.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after, type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { UpdateCheckResult, UpdateDownloadResult, UpdateFileActionResult } from "@orvlet/shared/release-feed";
import { TID_UPDATES_CHECK, TID_UPDATES_DOWNLOAD, WhatsNewUpdatesRows } from "../src/settings/WhatsNewUpdatesRows.js";

after(() => testDom.window.close());

const available: UpdateCheckResult = {
  status: "available",
  currentVersion: "1.0.0",
  checkedAt: "2026-10-06T00:00:00.000Z",
  version: "2.0.0",
  publishedAt: "2026-10-06",
  size: 2048,
  fileName: "Orvlet-2.0.0-arm64.dmg",
};

async function mount(t: TestContext, fileAction: () => Promise<UpdateFileActionResult>) {
  const calls: string[] = [];
  const platform = {
    checkForUpdates: async (): Promise<UpdateCheckResult> => {
      calls.push("check");
      return available;
    },
    downloadUpdate: async (): Promise<UpdateDownloadResult> => {
      calls.push("download");
      return { ok: true, path: "/Users/me/Downloads/Orvlet-2.0.0-arm64.dmg", version: "2.0.0" };
    },
    revealDownloadedUpdate: async () => {
      calls.push("reveal");
      return fileAction();
    },
    openDownloadedUpdate: async () => {
      calls.push("open");
      return fileAction();
    },
  };
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await act(async () => root.render(
    <WhatsNewUpdatesRows
      platform={platform}
      channel="stable"
      onChannelChange={() => {}}
      onOpenReleases={() => {}}
    />,
  ));
  const button = (text: string) =>
    [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === text) ?? null;
  const click = async (element: Element | null) => {
    assert.ok(element);
    await act(async () => {
      (element as HTMLElement).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };
  const status = () => container.querySelector('[role="status"]')?.textContent ?? "";
  await click(container.querySelector(`[data-testid="${TID_UPDATES_CHECK}"]`));
  await click(container.querySelector(`[data-testid="${TID_UPDATES_DOWNLOAD}"]`));
  assert.match(status(), /downloaded and verified/u);
  return { calls, button, click, status, container };
}

test("Open disk image refused by Main: the reason is shown and Download is offered again", async (t) => {
  const problem = "The downloaded update is missing or was changed after it was verified. Download it again.";
  const view = await mount(t, async () => ({ ok: false, problem }));
  await view.click(view.button("Open disk image"));
  assert.equal(view.status(), problem);
  assert.equal(view.button("Open disk image"), null);
  assert.ok(view.container.querySelector(`[data-testid="${TID_UPDATES_DOWNLOAD}"]`), "Download is offered again");
  assert.deepEqual(view.calls, ["check", "download", "open"]);
});

test("Show in Finder accepted by Main: the downloaded state stays", async (t) => {
  const view = await mount(t, async () => ({ ok: true }));
  await view.click(view.button("Show in Finder"));
  assert.match(view.status(), /downloaded and verified/u);
  assert.ok(view.button("Open disk image"));
  assert.deepEqual(view.calls, ["check", "download", "reveal"]);
});

test("a malformed reply (the preload rejects it) never leaves the button looking done", async (t) => {
  const view = await mount(t, async () => {
    throw new Error("Main returned an invalid update file response.");
  });
  await view.click(view.button("Open disk image"));
  assert.equal(view.status(), "The downloaded update could not be checked.");
});
