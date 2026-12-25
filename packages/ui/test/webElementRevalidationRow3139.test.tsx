// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3139 clause 2: a restored picked element is re-picked against its live page while its chip is
// dashed. The owning browser tab settles the same-id chip with a fresh snapshot; every silent case
// (no live tab, different workspace, navigated page) keeps the chip's captured snapshot.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { WebElementContextPayload } from "../src/lib/webElementContext.js";

const {
  dispatchWebElementContextAddToChat,
  getWebElementContextWorkspaceKey,
} = await import("../src/lib/webElementContext.js");
const { useWebElementContexts } = await import("../src/v4/composer/useWebElementContexts.js");
const {
  WEB_ELEMENT_CONTEXT_REVALIDATE_EVENT,
  WEB_ELEMENT_CONTEXT_REVALIDATION_MS,
  isWebElementContextRevalidationRequest,
  matchesWebElementContextRevalidation,
  repickOnOwningPage,
} = await import("../src/lib/webElementRevalidation.js");

const workspace = { workspacePath: "/synthetic/project", workspaceIdentity: "remote-A" };

function restoredPayload(id: string, overrides: Partial<WebElementContextPayload> = {}) {
  return {
    id,
    workspacePath: workspace.workspacePath,
    workspaceIdentity: workspace.workspaceIdentity,
    pageUrl: "http://fixture.test/pricing",
    pageTitle: "Pricing",
    tagName: "BUTTON",
    selector: "#buy",
    text: "Buy now",
    capturedAt: 1_700_000_000_000,
    ...overrides,
  } as WebElementContextPayload & { id: string };
}

async function mount(t: test.TestContext, element: React.ReactNode) {
  const container = testDom.window.document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await act(async () => root.render(element));
  return container;
}

test("restoring picked elements arms revalidation: dashed flag set and the owning page asked", async (t) => {
  const requests: unknown[] = [];
  const ask = (event: Event) => requests.push((event as CustomEvent).detail);
  window.addEventListener(WEB_ELEMENT_CONTEXT_REVALIDATE_EVENT, ask);
  t.after(() => window.removeEventListener(WEB_ELEMENT_CONTEXT_REVALIDATE_EVENT, ask));

  let current!: ReturnType<typeof useWebElementContexts>;
  function Consumer() {
    current = useWebElementContexts({ ...workspace });
    return null;
  }
  await mount(t, <Consumer />);

  const withSelector = restoredPayload("row3139-live");
  const withoutSelector = restoredPayload("row3139-selectorless", { selector: undefined });
  await act(async () => {
    current.replaceContexts([withSelector, withoutSelector]);
  });
  assert.equal(current.contexts.length, 2);
  assert.equal(current.contexts.find((c) => c.id === "row3139-live")?.revalidating, true);
  assert.equal(current.contexts.find((c) => c.id === "row3139-selectorless")?.revalidating, undefined);
  assert.equal(requests.length, 1, "only the selector-bearing element asks for a live re-pick");
  assert.deepEqual(requests[0], {
    id: "row3139-live",
    selector: "#buy",
    pageUrl: "http://fixture.test/pricing",
    workspacePath: workspace.workspacePath,
    workspaceIdentity: workspace.workspaceIdentity,
  });
});

test("a live tab settling the same id replaces the snapshot and ends the dashed state", async (t) => {
  let current!: ReturnType<typeof useWebElementContexts>;
  function Consumer() {
    current = useWebElementContexts({ ...workspace });
    return null;
  }
  await mount(t, <Consumer />);
  await act(async () => {
    current.replaceContexts([restoredPayload("row3139-settle")]);
  });
  assert.equal(current.contexts[0]?.revalidating, true);

  // The owning tab answers with the programmatic selector re-pick: same id, live snapshot.
  await act(async () => {
    dispatchWebElementContextAddToChat({
      ...restoredPayload("row3139-settle", { text: "Buy now — live price $9", capturedAt: 1_700_000_009_000 }),
    });
  });
  assert.equal(current.contexts.length, 1, "the chip was settled in place, not duplicated");
  assert.equal(current.contexts[0]?.text, "Buy now — live price $9");
  assert.equal(current.contexts[0]?.revalidating, undefined);
});

test("with no live page the window passes and the captured snapshot stays", async (t) => {
  let current!: ReturnType<typeof useWebElementContexts>;
  function Consumer() {
    current = useWebElementContexts({ ...workspace });
    return null;
  }
  await mount(t, <Consumer />);
  await act(async () => {
    current.replaceContexts([restoredPayload("row3139-keep")]);
  });
  assert.equal(current.contexts[0]?.revalidating, true);
  assert.ok(WEB_ELEMENT_CONTEXT_REVALIDATION_MS >= 1_000);
  await new Promise((resolve) => setTimeout(resolve, WEB_ELEMENT_CONTEXT_REVALIDATION_MS + 250));
  await act(async () => {});
  assert.equal(current.contexts.length, 1);
  assert.equal(current.contexts[0]?.text, "Buy now", "the captured snapshot survived untouched");
  assert.equal(current.contexts[0]?.revalidating, undefined, "the chip no longer looks pending");
});

test("a different id from a re-pick adds normally; malformed requests are rejected", async (t) => {
  let current!: ReturnType<typeof useWebElementContexts>;
  function Consumer() {
    current = useWebElementContexts({ ...workspace });
    return null;
  }
  await mount(t, <Consumer />);
  await act(async () => {
    current.replaceContexts([restoredPayload("row3139-other")]);
  });
  // A re-pick for another chip is an ordinary add, not a settle.
  await act(async () => {
    dispatchWebElementContextAddToChat({ ...restoredPayload("row3139-new"), id: "row3139-new" });
  });
  assert.equal(current.contexts.length, 2);
  assert.equal(current.contexts.find((c) => c.id === "row3139-other")?.revalidating, true);

  const valid = {
    id: "x",
    selector: "#buy",
    pageUrl: "http://fixture.test/pricing",
    workspacePath: workspace.workspacePath,
  };
  assert.equal(isWebElementContextRevalidationRequest(valid), true);
  assert.equal(isWebElementContextRevalidationRequest({ ...valid, id: "" }), false);
  assert.equal(isWebElementContextRevalidationRequest({ ...valid, selector: "" }), false);
  assert.equal(isWebElementContextRevalidationRequest({ ...valid, pageUrl: "" }), false);
  assert.equal(isWebElementContextRevalidationRequest({ ...valid, workspacePath: "" }), false);
  assert.equal(isWebElementContextRevalidationRequest({ ...valid, workspaceIdentity: 7 }), false);
  assert.equal(isWebElementContextRevalidationRequest(null), false);
});

test("only the owning tab on the captured origin may answer; every other tab stays silent", () => {
  const request = {
    id: "row3139-match",
    selector: "#buy",
    pageUrl: "http://fixture.test/pricing",
    workspacePath: workspace.workspacePath,
    workspaceIdentity: workspace.workspaceIdentity,
  };
  const ownKey = getWebElementContextWorkspaceKey(workspace.workspacePath, workspace.workspaceIdentity);
  assert.equal(matchesWebElementContextRevalidation(request, { workspaceKey: ownKey, currentUrl: "http://fixture.test/other" }), true, "same origin, any path");
  assert.equal(matchesWebElementContextRevalidation(request, { workspaceKey: ownKey, currentUrl: "http://fixture.test/" }), true);
  assert.equal(matchesWebElementContextRevalidation(request, { workspaceKey: ownKey, currentUrl: "https://fixture.test/" }), false, "navigated to another scheme");
  assert.equal(matchesWebElementContextRevalidation(request, { workspaceKey: ownKey, currentUrl: "http://elsewhere.test/" }), false, "navigated away");
  assert.equal(matchesWebElementContextRevalidation(request, { workspaceKey: ownKey, currentUrl: "" }), false, "tab not ready");
  assert.equal(matchesWebElementContextRevalidation(request, { workspaceKey: "another:workspace", currentUrl: "http://fixture.test/pricing" }), false, "different composer workspace");
  assert.equal(matchesWebElementContextRevalidation({ ...request, pageUrl: "not a url" }, { workspaceKey: ownKey, currentUrl: "http://fixture.test/" }), false, "unparseable capture");
});

test("a stale tab's re-pick cannot settle a chip after the composer moved on", async (t) => {
  let current!: ReturnType<typeof useWebElementContexts>;
  function Consumer() {
    current = useWebElementContexts({ ...workspace, scopeId: "draft-1" });
    return null;
  }
  const container = await mount(t, <Consumer />);
  await act(async () => {
    current.replaceContexts([restoredPayload("row3139-stale")]);
  });
  const [pending] = current.contexts;
  assert.equal(pending?.revalidating, true);
  // A late answer from a re-pick that started before the user removed the chip (the tab's own
  // liveness says it is no longer current) must not revive the removed chip.
  const stale = { ...pending, isCurrent: () => false };
  await act(async () => {
    current.removeContext("row3139-stale");
  });
  await act(async () => {
    dispatchWebElementContextAddToChat(stale, stale.isCurrent);
  });
  assert.equal(current.contexts.length, 0, "the removed chip stays removed");
  assert.equal(container.querySelector("[data-mention-pending]"), null);
});

test("local revalidation checks the file and query before and after the selector resolves", async () => {
  const pageUrl = "file:///work/site/a%20page.html?version=1#top";
  const other = "file:///work/site/b.html?version=1";
  const request = { id: "pick", selector: "#buy", pageUrl, ...workspace };
  const workspaceKey = getWebElementContextWorkspaceKey(workspace.workspacePath, workspace.workspaceIdentity);
  const tab = { workspaceKey, currentUrl: pageUrl.replace("top", "end") };
  for (const currentUrl of [other, pageUrl.replace("=1", "=2"), "about:blank", "data:text/plain,content", "file://server/work/site/a%20page.html?version=1"]) {
    assert.equal(matchesWebElementContextRevalidation(request, { workspaceKey, currentUrl }), false, currentUrl);
    assert.equal(matchesWebElementContextRevalidation({ ...request, pageUrl: currentUrl }, tab), false);
  }
  assert.equal(matchesWebElementContextRevalidation(request, tab), true);
  assert.equal(matchesWebElementContextRevalidation({ ...request, pageUrl: "about:blank" }, { workspaceKey, currentUrl: "about:blank" }), false);
  assert.equal(await repickOnOwningPage(request, { ...tab, currentUrl: other }, async () => assert.fail("wrong page must not run a selector")), null);
  let resolve!: (value: { payload: { pageUrl: string } }) => void;
  const inFlight = repickOnOwningPage(request, tab, () => new Promise<{ payload: { pageUrl: string } }>((done) => { resolve = done; }));
  resolve({ payload: { pageUrl: other } });
  assert.equal(await inFlight, null, "ignore the new document");
  const current = { payload: { pageUrl } };
  assert.equal(await repickOnOwningPage(request, tab, async () => current), current);
  assert.equal(await repickOnOwningPage(request, tab, async () => ({ ...current, isCurrent: () => false })), null);
});
