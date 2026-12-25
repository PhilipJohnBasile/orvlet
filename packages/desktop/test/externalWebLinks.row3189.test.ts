// Run with: pnpm exec tsx --test packages/desktop/test/externalWebLinks.row3189.test.ts
// Row 3189 (specs/default-web-browser.md): which links and files Orvlet accepts, and how a window is chosen and used.
import assert from "node:assert/strict";
import test from "node:test";
import { parseExternalWebTarget, routeExternalWebTarget, type ExternalWebLinkDeps } from "../src/main/externalWebLinks.ts";
import { isAllowedEmbeddedBrowserNewWindowUrl, isAllowedEmbeddedBrowserUrl, isAllowedLocalHtmlFileUrl } from "../src/main/embeddedBrowserNavigationPolicy.ts";

test("only http and https pages without credentials, and absolute HTML files, are accepted", () => {
  assert.deepEqual(parseExternalWebTarget("https://example.org/a?b=1#c"), { ok: true, url: "https://example.org/a?b=1#c", kind: "web" });
  assert.equal(parseExternalWebTarget(" http://127.0.0.1:8080/ ").ok, true);
  assert.deepEqual(parseExternalWebTarget("/Users/me/Site Files/index.html"), { ok: true, url: "file:///Users/me/Site%20Files/index.html", kind: "file" });
  for (const refused of [
    "file:///etc/passwd", "javascript:alert(1)", "data:text/html,hi", "orvlet://x", "ftp://example.org/", "https://user:pw@example.org/", "https://",
    "not a url", "", "/Users/me/notes.txt", "relative/index.html", "https://example.org/\u0000", `https://example.org/${"a".repeat(2100)}`,
  ]) {
    assert.equal(parseExternalWebTarget(refused).ok, false, refused);
  }
});

test("the guest policy loads local HTML documents and nothing else from file:", () => {
  for (const allowed of [
    "file:///Users/me/site/index.html",
    "file:///Users/me/site/page.htm",
    "file:///Users/me/site/doc.xhtml",
    "file://localhost/Users/me/site/index.html",
    "file:///Users/me/Site%20Files/My%20Page.HTML",
  ]) {
    assert.equal(isAllowedLocalHtmlFileUrl(allowed), true, allowed);
    assert.equal(isAllowedEmbeddedBrowserUrl(allowed), true, allowed);
  }
  for (const refused of [
    "file:///etc/passwd",
    "file:///Users/me/notes.txt",
    "file:///Users/me/site/",
    "file:///Users/me/photo.png",
    "file://server/share/index.html",
    "file://user:pw@localhost/Users/me/index.html",
    "https://example.org/index.html",
  ]) {
    assert.equal(isAllowedLocalHtmlFileUrl(refused), false, refused);
  }
  assert.equal(isAllowedEmbeddedBrowserUrl("file:///etc/passwd"), false);
  assert.equal(isAllowedEmbeddedBrowserUrl("https://example.org/"), true);
  // New windows never open local files, even HTML ones.
  assert.equal(isAllowedEmbeddedBrowserNewWindowUrl("file:///Users/me/site/index.html"), false);
});

function deps(overrides: Partial<ExternalWebLinkDeps<string>> = {}) {
  const calls: string[] = [];
  const base: ExternalWebLinkDeps<string> = {
    mode: async () => "tab",
    resolveWindow: () => "window-1",
    ensureWindow: async () => void calls.push("ensureWindow"),
    rendererReady: async () => true,
    activate: (window) => void calls.push(`activate ${window}`),
    openInBrowserPanel: (window, url) => void calls.push(`tab ${window} ${url}`),
    startTaskWithPage: (window, url) => void calls.push(`task ${window} ${url}`),
    log: () => undefined,
  };
  return { calls, deps: { ...base, ...overrides } };
}

test("a link opens as a tab by default and starts a task in task mode; an invalid link touches no window", async () => {
  const target = parseExternalWebTarget("https://example.org/");
  const tab = deps();
  assert.equal(await routeExternalWebTarget(tab.deps, target), true);
  assert.deepEqual(tab.calls, ["activate window-1", "tab window-1 https://example.org/"]);
  const task = deps({ mode: async () => "task" });
  await routeExternalWebTarget(task.deps, target);
  assert.deepEqual(task.calls, ["activate window-1", "task window-1 https://example.org/"]);
  const refused = deps();
  assert.equal(await routeExternalWebTarget(refused.deps, parseExternalWebTarget("javascript:alert(1)")), false);
  assert.deepEqual(refused.calls, []);
});

test("with no window one is opened first, and a window that is not ready takes nothing", async () => {
  let opened = false;
  const cold = deps({ resolveWindow: () => (opened ? "window-2" : null), ensureWindow: async () => void (opened = true) });
  assert.equal(await routeExternalWebTarget(cold.deps, parseExternalWebTarget("https://example.org/")), true);
  assert.equal(opened, true);
  assert.deepEqual(cold.calls, ["activate window-2", "tab window-2 https://example.org/"]);
  const stuck = deps({ rendererReady: async () => false });
  assert.equal(await routeExternalWebTarget(stuck.deps, parseExternalWebTarget("https://example.org/")), false);
  assert.deepEqual(stuck.calls, []);
});
