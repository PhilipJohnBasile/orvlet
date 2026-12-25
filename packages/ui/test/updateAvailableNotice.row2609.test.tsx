// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/updateAvailableNotice.row2609.test.tsx
// specs/manual-in-app-updates.md, "Automatic check": the dismissible notice shows version and notes,
// Download (verified) is the manual download, installing is left to the user, Dismiss tells Main.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { after, type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { AvailableUpdateNotice, UpdateDownloadResult } from "@orvlet/shared/release-feed";
import { TID_UPDATE_NOTICE, TID_UPDATE_NOTICE_DISMISS, TID_UPDATE_NOTICE_DOWNLOAD, UpdateAvailableNotice } from "../src/settings/UpdateAvailableNotice.js";

after(() => testDom.window.close());

const notice: AvailableUpdateNotice = { version: "2026.11.1.1", publishedAt: "2026-11-01", notes: "Faster startup.", size: 4096 };

async function mount(t: TestContext, download: () => Promise<UpdateDownloadResult>) {
  const calls: string[] = [];
  let announce: ((update: AvailableUpdateNotice) => void) | undefined;
  const platform = {
    onUpdateAvailable: (handler: (update: AvailableUpdateNotice) => void) => { announce = handler; return () => { announce = undefined; }; },
    dismissUpdateNotice: async (version: string) => { calls.push(`dismiss ${version}`); },
    downloadUpdate: async () => { calls.push("download"); return download(); },
    revealDownloadedUpdate: async () => { calls.push("reveal"); return { ok: true as const }; },
    openDownloadedUpdate: async () => { calls.push("open"); return { ok: true as const }; },
  };
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); container.remove(); });
  await act(async () => root.render(<UpdateAvailableNotice platform={platform} />));
  const click = async (testId: string) => {
    const element = container.querySelector(`[data-testid="${testId}"]`);
    assert.ok(element, testId);
    await act(async () => { (element as HTMLElement).click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  };
  const text = () => container.querySelector(`[data-testid="${TID_UPDATE_NOTICE}"]`)?.textContent ?? "";
  return { calls, container, click, text, announce: async () => act(async () => announce?.(notice)) };
}

test("nothing is shown until Main announces a verified release; then version and notes appear", async (t) => {
  const view = await mount(t, async () => ({ ok: true, path: "/x", version: "2026.11.1.1" }));
  assert.equal(view.text(), "");
  await view.announce();
  assert.match(view.text(), /Update available/u);
  assert.match(view.text(), /2026\.11\.1\.1 is available/u);
  assert.match(view.text(), /Faster startup\./u);
  assert.deepEqual(view.calls, [], "showing the notice downloads nothing");
});

test("Download (verified) saves the release and leaves installing to the user", async (t) => {
  const view = await mount(t, async () => ({ ok: true, path: "/Users/me/Downloads/Orvlet.dmg", version: "2026.11.1.1" }));
  await view.announce();
  await view.click(TID_UPDATE_NOTICE_DOWNLOAD);
  assert.match(view.text(), /downloaded and verified: \/Users\/me\/Downloads\/Orvlet\.dmg/u);
  assert.match(view.text(), /install it yourself/u);
  assert.deepEqual(view.calls, ["download"]);
});

test("a refused download shows the reason; Dismiss tells Main and hides the notice", async (t) => {
  const view = await mount(t, async () => ({ ok: false, problem: "Checksum mismatch." }));
  await view.announce();
  await view.click(TID_UPDATE_NOTICE_DOWNLOAD);
  assert.match(view.text(), /Checksum mismatch\./u);
  await view.click(TID_UPDATE_NOTICE_DISMISS);
  assert.equal(view.text(), "");
  assert.deepEqual(view.calls, ["download", "dismiss 2026.11.1.1"]);
});
