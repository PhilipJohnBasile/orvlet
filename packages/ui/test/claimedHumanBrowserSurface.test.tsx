import assert from "node:assert/strict";
import { test } from "node:test";
import { findScreenshotSurfaceTabForRender, isBrowserScreenshotSurfacePreparePayload } from "../src/browser-use/useBrowserScreenshotSurfaceRequest.js";
import type { BrowserViewScreenshotSurfacePreparePayload } from "@orvlet/shared";
import type { BrowserSidePaneTab } from "../src/lib/workspaceSidePane.js";
const request: BrowserViewScreenshotSurfacePreparePayload = {
  requestId: "r", workspaceKey: "identity", sessionId: "agent-child", surfaceOwnerSessionId: "human-parent",
  remoteSessionId: "remote", browserId: "iab:child", browserGeneration: 2, tabId: "browser:human",
  webContentsId: 9, viewport: { width: 900, height: 700 },
};
const tab: BrowserSidePaneTab = { type: "browser", id: request.tabId, workspaceKey: "identity",
  ownerTaskId: "human-parent", remoteSessionId: "remote", residency: "live-background" };
test("native claim composes the existing human shell without changing its parent owner", () => {
  const before = JSON.stringify(tab);
  assert.equal(findScreenshotSurfaceTabForRender([tab], request), tab);
  assert.equal(JSON.stringify(tab), before);
  assert.notEqual(request.sessionId, tab.ownerTaskId);
});
test("tab ID alone, wrong human/remote/workspace scope and suspended shell cannot admit composition", () => {
  for (const delta of [{surfaceOwnerSessionId: undefined}, {surfaceOwnerSessionId: "other"},
    {remoteSessionId: "other"}, {workspaceKey: "same-path-other-identity"}, {surfaceOwnerSessionId: ""}]) {
    assert.equal(findScreenshotSurfaceTabForRender([tab], {...request, ...delta}), undefined);
  }
  assert.equal(findScreenshotSurfaceTabForRender([{...tab, residency: "suspended"}], request), undefined);
});
test("malformed IPC identities and nonfinite viewport are refused before rendering", () => {
  for (const delta of [{browserGeneration: NaN}, {webContentsId: 0}, {sessionId: ""},
    {remoteSessionId: 3}, {viewport: {width: Infinity, height: 1}}]) {
    assert.equal(isBrowserScreenshotSurfacePreparePayload({...request, ...delta}), false);
  }
});
