// SPDX-License-Identifier: Apache-2.0
// Row 3306 remaining UI wiring tests: auto repo favicon discovery & caching (`useAutoRepoFavicon`),
// inline visual-reply issue-link routing (`VisualReplyToolRow`), and side-chat Cmd+G/Find Next
// stepping (`requestFocusedAuxThreadFindStep` + `UnifiedAuxThreadViewer`).
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  clearAutoRepoFaviconCacheForTests,
  discoverAutoRepoFaviconDataUrl,
  useAutoRepoFavicon,
  type AutoRepoFaviconFileService,
} from "../src/hooks/useAutoRepoFavicon.js";
import { ProjectMonogram } from "../src/ProjectMonogram.js";
import { resolveVisualReplyIssueUrlHandler } from "../src/v4/VisualReplyToolRow.js";
import {
  requestFocusedAuxThreadFind,
  requestFocusedAuxThreadFindStep,
} from "../src/app-shell/auxThreadFind.js";
import { UnifiedAuxThreadViewer } from "../src/app-shell/UnifiedAuxThreadViewer.js";

test("Row 3306: discoverAutoRepoFaviconDataUrl batches <=15 paths, resolves Flutter web/favicon.png, and obeys precedence", async () => {
  const batchSizes: number[] = [];
  const readCalls: Array<{ path: string; withinRoot?: string }> = [];
  const existingSet = new Set(["/repo/flutter-app/web/favicon.png"]);
  const fileService: AutoRepoFaviconFileService = {
    async checkFilesExist({ paths }) {
      batchSizes.push(paths.length);
      assert.ok(paths.length <= 15, `batch exceeded FILE_EXISTENCE_BATCH_LIMIT (15): ${paths.length}`);
      return paths.map((p) => ({ path: p, exists: existingSet.has(p) }));
    },
    async readMediaPreview({ path, withinRoot }) {
      readCalls.push({ path, withinRoot });
      return {
        path,
        mediaType: "image/png",
        dataBase64: Buffer.from("png-bytes").toString("base64"),
        totalBytes: 9,
      };
    },
  };

  const flutterUrl = await discoverAutoRepoFaviconDataUrl({
    workspacePath: "/repo/flutter-app",
    fileService,
  });
  assert.deepEqual(batchSizes, [15, 4]);
  assert.equal(flutterUrl, `data:image/png;base64,${Buffer.from("png-bytes").toString("base64")}`);
  assert.deepEqual(readCalls, [
    { path: "/repo/flutter-app/web/favicon.png", withinRoot: "/repo/flutter-app" },
  ]);

  // Higher-precedence root favicon short-circuits after batch 1 and beats public/favicon.ico & web/favicon.png.
  batchSizes.length = 0;
  readCalls.length = 0;
  existingSet.clear();
  existingSet.add("/repo/web-app/favicon.svg");
  existingSet.add("/repo/web-app/public/favicon.ico");
  existingSet.add("/repo/web-app/web/favicon.png");
  const rootUrl = await discoverAutoRepoFaviconDataUrl({
    workspacePath: "/repo/web-app",
    fileService: {
      ...fileService,
      async readMediaPreview({ path, withinRoot }) {
        readCalls.push({ path, withinRoot });
        return { path, mediaType: "image/svg+xml", dataBase64: "PHN2Zz48L3N2Zz4=", totalBytes: 11 };
      },
    },
  });
  assert.deepEqual(batchSizes, [15], "short-circuits batch 2 when batch 1 already matched");
  assert.equal(rootUrl, "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=");
  assert.equal(readCalls[0]?.path, "/repo/web-app/favicon.svg");
});

test("Row 3306: useAutoRepoFavicon renders favicon in ProjectMonogram, caches by workspace identity, and yields when disabled", async () => {
  clearAutoRepoFaviconCacheForTests();
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  let probeCalls = 0;
  const fileService: AutoRepoFaviconFileService = {
    async checkFilesExist({ paths }) {
      probeCalls += 1;
      return paths.map((p) => ({ path: p, exists: p.endsWith("/favicon.png") }));
    },
    async readMediaPreview({ path }) {
      return { path, mediaType: "image/png", dataBase64: "iVBORw0KGgo=", totalBytes: 8 };
    },
  };

  function Harness({ enabled, workspaceKey }: { enabled: boolean; workspaceKey: string }) {
    const faviconUrl = useAutoRepoFavicon({
      workspaceKey,
      workspacePath: "/repo/alpha",
      enabled,
      fileService,
    });
    return <ProjectMonogram displayName="Alpha" seedKey={workspaceKey} faviconUrl={faviconUrl} />;
  }

  try {
    // When disabled (e.g. explicit project icon set or remote workspace), never probes and renders monogram.
    await act(async () => root.render(<Harness enabled={false} workspaceKey="/repo/alpha" />));
    assert.equal(probeCalls, 0);
    assert.ok(container.querySelector("[data-testid=project-monogram]"));

    // Enabled discovers favicon and renders <img data-testid="project-favicon">.
    await act(async () => root.render(<Harness enabled workspaceKey="/repo/alpha" />));
    const img = container.querySelector<HTMLImageElement>("[data-testid=project-favicon]");
    assert.ok(img);
    assert.equal(img.getAttribute("src"), "data:image/png;base64,iVBORw0KGgo=");
    assert.equal(probeCalls, 1);

    // Re-mounting same workspaceKey uses cache (no extra IPC).
    await act(async () => root.render(<Harness enabled={false} workspaceKey="/repo/alpha" />));
    await act(async () => root.render(<Harness enabled workspaceKey="/repo/alpha" />));
    assert.equal(probeCalls, 1);
  } finally {
    await act(async () => root.unmount());
    clearAutoRepoFaviconCacheForTests();
  }
});

test("Row 3306: VisualReplyToolRow issue-link routing delegates GitHub/Linear issue URLs in-app and declines non-issue URLs", () => {
  const openedBrowser: string[] = [];
  const handler = resolveVisualReplyIssueUrlHandler({
    onOpenBrowserUrl: (url) => openedBrowser.push(url),
  });
  assert.ok(handler);
  assert.equal(handler("https://github.com/acme/orvlet/issues/3306"), true);
  assert.equal(handler("https://linear.app/orvlet/issue/ORV-42/polish"), true);
  assert.equal(handler("https://example.com/not-an-issue"), false);
  assert.equal(handler("https://github.com/acme/orvlet/pull/12"), false);
  assert.deepEqual(openedBrowser, [
    "https://github.com/acme/orvlet/issues/3306",
    "https://linear.app/orvlet/issue/ORV-42/polish",
  ]);

  // Explicit `onOpenIssueUrl` takes precedence over `onOpenBrowserUrl`.
  const openedCustom: string[] = [];
  const custom = resolveVisualReplyIssueUrlHandler({
    onOpenIssueUrl: (url) => {
      openedCustom.push(url);
      return true;
    },
    onOpenBrowserUrl: () => {
      throw new Error("should not call browser fallback when onOpenIssueUrl is set");
    },
  });
  assert.equal(custom?.("https://github.com/acme/orvlet/issues/99"), true);
  assert.deepEqual(openedCustom, ["https://github.com/acme/orvlet/issues/99"]);

  // Neither callback -> undefined so external confirmation applies.
  assert.equal(resolveVisualReplyIssueUrlHandler({}), undefined);
});

test("Row 3306: side-chat Find Next / Previous steps focused side-chat matches via requestFocusedAuxThreadFindStep", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <UnifiedAuxThreadViewer kind="side-chat" activeTabId="s" title="Side" workspacePath="/repo">
          <button id="msg">Focus</button>
          <p>Alpha first</p>
          <p>Alpha second</p>
          <p>Alpha third</p>
        </UnifiedAuxThreadViewer>,
      ),
    );
    const btn = container.querySelector<HTMLButtonElement>("#msg")!;
    btn.focus();
    // Before opening find bar, step returns false so native Find Next falls back to opening find.
    assert.equal(requestFocusedAuxThreadFindStep("next"), false);

    await act(async () => {
      assert.equal(requestFocusedAuxThreadFind(), true);
    });
    const input = container.querySelector<HTMLInputElement>("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "alpha");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(container.querySelector("[aria-live]")?.textContent, "1 of 3");

    await act(async () => {
      assert.equal(requestFocusedAuxThreadFindStep("next"), true);
    });
    assert.equal(container.querySelector("[aria-live]")?.textContent, "2 of 3");

    await act(async () => {
      assert.equal(requestFocusedAuxThreadFindStep("previous"), true);
    });
    assert.equal(container.querySelector("[aria-live]")?.textContent, "1 of 3");

    await act(async () => {
      assert.equal(requestFocusedAuxThreadFindStep("previous"), true);
    });
    assert.equal(container.querySelector("[aria-live]")?.textContent, "3 of 3");

    // Direct Ctrl/Cmd+G and Shift+Ctrl/Cmd+G keydown inside the side-chat also step matches.
    const isApple = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "g",
          code: "KeyG",
          metaKey: isApple,
          ctrlKey: !isApple,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    assert.equal(container.querySelector("[aria-live]")?.textContent, "1 of 3");

    await act(async () => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "G",
          code: "KeyG",
          shiftKey: true,
          metaKey: isApple,
          ctrlKey: !isApple,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    assert.equal(container.querySelector("[aria-live]")?.textContent, "3 of 3");
  } finally {
    await act(async () => root.unmount());
  }
});
