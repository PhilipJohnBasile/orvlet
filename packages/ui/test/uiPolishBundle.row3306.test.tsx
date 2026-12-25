import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { findMatchesAcrossBlocks, requestFocusedAuxThreadFind } from "../src/app-shell/auxThreadFind.js";
import { UnifiedAuxThreadViewer } from "../src/app-shell/UnifiedAuxThreadViewer.js";
import { loadKeyboardLayoutMap, matchesCtrlShortcut, matchesPrimaryShortcut } from "../src/lib/keyboardShortcuts.js";
import { resolveAutoRepoFaviconCandidate } from "../src/lib/projectPrefs.js";
import {
  formatScreenReaderStatusNarration,
  normalizeMultiSelectAnswer,
  parseComposerDroppedText,
  preserveInsightCalloutLineBreaks,
} from "../src/lib/uiPolishHelpers.js";
import { isVisualReplyIssueUrl } from "../src/visual-replies/visualReplyIssueUrl.js";
import { inlineVisualReplyWidth } from "../src/visual-replies/inlineVisualReplyWidth.js";

test("layout snapshots disambiguate remapped Latin keys and preserve code fallback for non-Latin keys", async () => {
  const azerty = new Map([["KeyQ", "a"], ["KeyA", "q"]]);
  assert.equal(await loadKeyboardLayoutMap({ keyboard: { getLayoutMap: async () => azerty } }), azerty);
  assert.equal(await loadKeyboardLayoutMap({ keyboard: { getLayoutMap: async () => { throw new Error("Denied"); } } }), undefined);
  assert.equal(await loadKeyboardLayoutMap({}), undefined);
  const event = { key: "Unidentified", code: "KeyQ", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false };
  assert.equal(matchesCtrlShortcut(event, "a", azerty), true);
  assert.equal(matchesCtrlShortcut(event, "q", azerty), false);
  assert.equal(matchesCtrlShortcut(event, "q", new Map([["KeyQ", "й"]])), true);
  assert.equal(matchesCtrlShortcut({ ...event, key: "A" }, "a"), true);
  const qwertz = new Map([["KeyY", "z"]]);
  const macEvent = { ...event, code: "KeyY", ctrlKey: false, metaKey: true };
  assert.equal(matchesPrimaryShortcut(macEvent, "z", { platform: "MacIntel" }, qwertz), true);
  assert.equal(matchesPrimaryShortcut({ ...macEvent, altKey: true }, "z", { platform: "MacIntel" }, qwertz), false);
});

test("repository candidate precedence is stable and accepts only contained allowlisted paths", () => {
  assert.equal(resolveAutoRepoFaviconCandidate(["favicon.png", "public/favicon.ico", "web/favicon.png"]), "favicon.png");
  assert.equal(resolveAutoRepoFaviconCandidate(["web/favicon.png"]), "web/favicon.png");
  assert.equal(resolveAutoRepoFaviconCandidate(["static/favicon.svg", "src/app/favicon.ico"]), "src/app/favicon.ico");
  assert.equal(resolveAutoRepoFaviconCandidate(["assets/favicon.ico"]), "assets/favicon.ico");
  assert.equal(resolveAutoRepoFaviconCandidate(["/favicon.png", "../favicon.png", "public/../favicon.ico", "favicon.html", "C:\\favicon.ico"]), null);
});

test("issue routes recognize only exact HTTPS provider hosts and issue paths", () => {
  assert.equal(isVisualReplyIssueUrl("https://github.com/acme/project/issues/42?x=1#comment"), true);
  assert.equal(isVisualReplyIssueUrl("https://linear.app/acme/issue/ENG-42/fix-the-build"), true);
  for (const url of [
    "/acme/project/issues/42", "https://github.com.evil.test/acme/project/issues/42",
    "https://github.com/acme/project/pull/42", "https://github.com/acme/project/issues/42/extra",
    "https://user@github.com/acme/project/issues/42", "http://linear.app/team/issue/ENG-42",
  ]) assert.equal(isVisualReplyIssueUrl(url), false, url);
});

test("width changes notify subscribers and remain usable without storage", () => {
  const storage = window.localStorage;
  const previous = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
  let value = "";
  const unsubscribe = inlineVisualReplyWidth.subscribe(() => { value = inlineVisualReplyWidth.read(); });
  try {
    assert.equal(inlineVisualReplyWidth.read(), "chat");
    inlineVisualReplyWidth.write("wide");
    assert.equal(value, "wide");
    assert.equal(storage.getItem("orvlet:inline-visual-reply-width"), "wide");
    storage.setItem("orvlet:inline-visual-reply-width", "corrupt");
    assert.equal(inlineVisualReplyWidth.read(), "chat");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, get() { throw new Error("Denied"); } });
    inlineVisualReplyWidth.write("full");
    assert.equal(value, "full");
  } finally {
    inlineVisualReplyWidth.write("chat");
    unsubscribe();
    if (previous) Object.defineProperty(globalThis, "localStorage", previous);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});

test("composer helpers retain formatting and explicit empty answers", () => {
  assert.equal(parseComposerDroppedText("  one\r\n\ttwo\u0000\u001b\n"), "  one\n\ttwo\n");
  assert.equal(parseComposerDroppedText("file:///a%20b\r\nfile:///c"), "file:///a%20b\nfile:///c");
  assert.deepEqual(normalizeMultiSelectAnswer([], true), []);
  assert.equal(normalizeMultiSelectAnswer([], false), null);
  assert.deepEqual(normalizeMultiSelectAnswer(["b", "a", "b"], true), ["b", "a"]);
  assert.equal(formatScreenReaderStatusNarration({ label: "Worktree", additions: 1, deletions: 2, cpuPercent: 0 }),
    "Worktree, 1 addition, 2 deletions, 0 percent CPU");
  assert.equal(preserveInsightCalloutLineBreaks("One\r\n\r\nTwo\rThree"), "One\n\nTwo\nThree");
});

test("find preserves inline continuity and separates adjacent blocks", () => {
  const content = document.createElement("div");
  content.innerHTML = "<p>foo<strong>bar</strong></p><div>BAZ</div><p hidden>secret</p>";
  assert.equal(findMatchesAcrossBlocks(content, "foobar").length, 1);
  assert.equal(findMatchesAcrossBlocks(content, "barbaz").length, 0);
  assert.equal(findMatchesAcrossBlocks(content, "BAR baz").length, 1);
  assert.equal(findMatchesAcrossBlocks(content, "secret").length, 0);
  assert.equal(findMatchesAcrossBlocks(content, ".").length, 0);
});

test("side-chat find consumes Control+F and Escape, finds matches and wraps navigation", async () => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  let escaped = 0;
  const onWindowKey = () => { escaped += 1; };
  window.addEventListener("keydown", onWindowKey);
  const press = (target: Element, key: string, ctrlKey = false) => target.dispatchEvent(
    new KeyboardEvent("keydown", { key, ctrlKey, bubbles: true, cancelable: true }),
  );
  try {
    await act(async () => root.render(
      <UnifiedAuxThreadViewer kind="side-chat" activeTabId="s" title="Side" workspacePath="/repo">
        <button id="message">Focus message</button><p>One</p><p>One again</p>
      </UnifiedAuxThreadViewer>,
    ));
    const message = container.querySelector<HTMLButtonElement>("#message")!;
    message.focus();
    await act(async () => { assert.equal(press(message, "f", true), false); });
    const input = container.querySelector<HTMLInputElement>("input")!;
    assert.equal(document.activeElement, input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "one");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    assert.equal(container.querySelector("[aria-live]")?.textContent, "1 of 2");
    await act(async () => { press(input, "Enter"); });
    assert.equal(container.querySelector("[aria-live]")?.textContent, "2 of 2");
    await act(async () => { press(input, "Enter"); });
    assert.equal(container.querySelector("[aria-live]")?.textContent, "1 of 2");
    await act(async () => { assert.equal(press(input, "Escape"), false); });
    assert.equal(container.querySelector("input"), null);
    assert.equal(document.activeElement, message);
    assert.equal(escaped, 0);
    await act(async () => { assert.equal(requestFocusedAuxThreadFind(), true); });
    assert.ok(container.querySelector("input"));
  } finally {
    window.removeEventListener("keydown", onWindowKey);
    await act(async () => root.unmount());
  }
});

test("the artifact bridge confirms external links only when an in-app handler declines", async () => {
  const { McpAppBridgeHost } = await import("../src/artifacts/mcpAppBridge.js");
  const actions: string[] = [];
  const replies: unknown[] = [];
  const host = new McpAppBridgeHost({
    serverName: "visual-reply",
    toolName: "publish_html_page",
    hostVersion: "test",
    theme: "light",
    isAppCallableTool: () => false,
    callTool: async () => ({ content: [] }),
    readResource: async () => ({ contents: [] }),
    handleOpenLink: (url) => {
      if (!isVisualReplyIssueUrl(url)) return false;
      actions.push(`in-app ${url}`);
      return true;
    },
    confirmOpenLink: async (url) => { actions.push(`confirm ${url}`); return true; },
    openLink: (url) => { actions.push(`external ${url}`); },
    suggestMessage: () => {},
    onSizeChanged: () => {},
    log: () => {},
    post: (reply) => { replies.push(reply); },
  }, { input: {}, result: null });
  const link = (id: number, url: string) => host.receive(JSON.stringify({
    jsonrpc: "2.0", method: "ui/open-link", id, params: { url },
  }));
  const issueUrl = "https://github.com/acme/project/issues/42";
  const otherUrl = "https://example.test";
  await link(1, issueUrl);
  await link(2, otherUrl);
  await link(3, "javascript:void(0)");
  assert.deepEqual(actions, [`in-app ${issueUrl}`, `confirm ${otherUrl}`, `external ${otherUrl}`]);
  assert.deepEqual(replies.slice(0, 2), [
    { jsonrpc: "2.0", id: 1, result: {} },
    { jsonrpc: "2.0", id: 2, result: {} },
  ]);
});

test("thread-link focus reveals bounded local preview metadata", async () => {
  const { ThreadLinkHoverCard } = await import("../src/v4/ThreadLinkHoverCard.js");
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const title = "A".repeat(180);
  try {
    await act(async () => root.render(
      <ThreadLinkHoverCard href="#thread" title={title} status="Running" branch="main" workspace="/repo" lastUpdated="just now" />,
    ));
    const link = container.querySelector("a")!;
    assert.equal(link.textContent, `@${title.slice(0, 160)}`);
    await act(async () => {
      link.focus();
      await new Promise((resolve) => setTimeout(resolve, 725));
    });
    const card = document.querySelector("[data-slot=hover-card-content]");
    assert.ok(card);
    assert.match(card.textContent!, /RunningBranch mainWorkspace \/repoUpdated just now/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("browser tab context actions are opt-in and receive the tab identity", async () => {
  globalThis.DOMRect = testDom.window.DOMRect;
  const { Tabs, TabsList } = await import("../src/components/ui/tabs.js");
  const { SortableSidePaneTabTrigger } = await import("../src/app-shell/SidePaneTabTrigger.js");
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  const actions: string[] = [];
  const renderMenu = async (tab: Parameters<typeof SortableSidePaneTabTrigger>[0]["tab"], enabled: boolean) => {
    await act(async () => root.render(
      <Tabs key={tab.id} value={tab.id}>
        <TabsList>
          <SortableSidePaneTabTrigger
            tab={tab}
            title="Tab"
            closeTabLabel="Close"
            closeTabMenuLabel="Close tab"
            closeOtherTabsLabel="Close other tabs"
            closeAllTabsLabel="Close all tabs"
            diffBadgeLabel=""
            isActive
            onActivateTab={() => {}}
            onCloseTab={() => {}}
            onCloseOtherTabs={() => {}}
            onCloseAllTabs={() => {}}
            canCloseOtherTabs={false}
            {...(enabled ? {
              onReloadBrowserTab: (id: string) => actions.push(`reload ${id}`),
              onDuplicateBrowserTab: (id: string) => actions.push(`duplicate ${id}`),
            } : {})}
          />
        </TabsList>
      </Tabs>,
    ));
    await act(async () => {
      container.querySelector("[role=tab]")!.dispatchEvent(
        new MouseEvent("contextmenu", { bubbles: true, cancelable: true }),
      );
    });
  };
  const item = (label: string) => [...document.querySelectorAll<HTMLElement>("[role=menuitem]")]
    .find((element) => element.textContent === label);
  try {
    await renderMenu({ id: "browser-disabled", type: "browser" }, false);
    assert.ok(item("Close tab"));
    assert.equal(item("Reload tab"), undefined);
    assert.equal(item("Duplicate tab"), undefined);

    await renderMenu({ id: "browser-1", type: "browser" }, true);
    assert.ok(item("Duplicate tab"));
    await act(async () => item("Reload tab")!.click());
    await renderMenu({ id: "use-1", type: "browser-use", sessionId: "s", tabId: "guest" }, true);
    assert.ok(item("Reload tab"));
    await act(async () => item("Duplicate tab")!.click());
    assert.deepEqual(actions, ["reload browser-1", "duplicate use-1"]);
  } finally {
    await act(async () => root.unmount());
  }
});
