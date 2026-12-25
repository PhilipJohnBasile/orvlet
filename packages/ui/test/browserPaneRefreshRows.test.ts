// Browser pane rows 1897 (Keep cookies), 1901 (open local HTML/PDF/video paths in the pane) and
// 1906 (contextual prompt suggestions). Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/browserPaneRefreshRows.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createBrowserCookiePolicy, type CookieSessionLike } from "../../desktop/src/main/browserView/browserCookiePolicy.ts";
import { localBrowserPaneFileKind, shouldOpenLocalFileInBrowserPane } from "../src/lib/localFileBrowserOpen.ts";
import { webPagePromptSuggestions, withWebPageSuggestions } from "../src/v4/composer/webPagePromptSuggestions.ts";
import { getBrowserPageContext, pageContextUrl, setBrowserPageContext } from "../src/lib/browserPageContext.ts";
import { resolvePromptSuggestionSettings } from "../src/v4/composer/promptSuggestions.ts";
import { appSettingsPatchSchema } from "../../shared/src/validationAppSettings.ts";

function fakeSession() {
  const log: string[] = [];
  const session: CookieSessionLike = {
    clearStorageData: async (options) => void log.push(`clear:${options.storages.join(",")}`),
    cookies: { flushStore: async () => void log.push("flush") },
  };
  return { session, log };
}

test("Keep cookies (row 1897): on by default, persisted, and off removes the cookies at quit and at the next start", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-cookie-policy-"));
  try {
    const filePath = join(dir, "browser-cookie-policy.json");
    const { session, log } = fakeSession();
    const policy = await createBrowserCookiePolicy({ filePath, session });
    assert.equal(policy.get(), true, "the earlier behavior is kept by default");
    assert.equal(await policy.enforce(), false);
    assert.deepEqual(log, [], "keeping cookies touches nothing");

    const changes: boolean[] = [];
    const withEvents = await createBrowserCookiePolicy({ filePath, session, onChanged: (keep) => changes.push(keep) });
    await withEvents.set(false);
    assert.deepEqual(changes, [false]);
    assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), { version: 1, keepCookies: false });
    assert.equal(await withEvents.enforce(), true, "quit: the cookies are removed");
    assert.deepEqual(log, ["clear:cookies", "flush"], "only cookies, not the rest of the profile, and flushed to disk");

    const restarted = await createBrowserCookiePolicy({ filePath, session });
    assert.equal(restarted.get(), false, "the choice survives a restart");
    log.length = 0;
    assert.equal(await restarted.enforce(), true, "start: cookies left by an unclean exit are removed");
    await restarted.set(true);
    assert.equal(await restarted.enforce(), false);
    assert.equal(JSON.parse(await readFile(filePath, "utf8")).keepCookies, true);

    await writeFile(filePath, "{broken", "utf8");
    assert.equal((await createBrowserCookiePolicy({ filePath, session })).get(), true, "an unreadable file falls back to keeping cookies");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Keep cookies: a failing clear is reported as not enforced and logged without cookie data", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-cookie-policy-"));
  try {
    const warnings: string[] = [];
    const policy = await createBrowserCookiePolicy({
      filePath: join(dir, "p.json"),
      session: { clearStorageData: async () => { throw new Error("secret=abc"); }, cookies: { flushStore: async () => undefined } },
      logger: { warn: (message) => warnings.push(message) },
    });
    await policy.set(false);
    assert.equal(await policy.enforce(), false);
    assert.deepEqual(warnings, ["[browser-cookies] removing the cookies failed"]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("local HTML, PDF and video paths from chat open in the browser pane; remote files and other types do not (row 1901)", () => {
  assert.equal(localBrowserPaneFileKind("/work/app/report.html"), "html");
  assert.equal(localBrowserPaneFileKind("/work/app/report.HTM"), "html");
  assert.equal(localBrowserPaneFileKind("/work/app/spec.PDF"), "pdf");
  for (const name of ["demo.mp4", "demo.MOV", "clip.webm", "clip.m4v", "clip.ogv"]) assert.equal(localBrowserPaneFileKind(`/w/${name}`), "video", name);
  for (const name of ["notes.md", "main.ts", "archive.pdf.zip", "pdf", ".pdf", "image.png"]) assert.equal(localBrowserPaneFileKind(`/w/${name}`), null, name);
  assert.equal(localBrowserPaneFileKind("C:\\work\\demo.mp4"), "video");
  assert.equal(shouldOpenLocalFileInBrowserPane({ path: "/w/a.pdf" }), true);
  assert.equal(shouldOpenLocalFileInBrowserPane({ path: "/w/a.pdf", workspaceIdentity: "  " }), true);
  assert.equal(shouldOpenLocalFileInBrowserPane({ path: "/w/a.pdf", workspaceIdentity: "ssh:host:/w" }), false, "a path on another machine is never a local file URL");
  assert.equal(shouldOpenLocalFileInBrowserPane({ path: "/w/a.mp4", workspaceRemoteSessionId: "r1" }), false);
  assert.equal(shouldOpenLocalFileInBrowserPane({ path: "/w/a.ts" }), false);
});

test("prompt suggestions follow the page in the browser pane and use only the site, path shape and title (row 1906)", () => {
  const first = (url: string, title = "") => webPagePromptSuggestions({ url, title });
  assert.match(first("http://localhost:5173/")!.suggestions.join("|"), /console errors/u);
  assert.match(first("https://www.youtube.com/watch?v=abc")!.suggestions[0]!, /video/u);
  assert.match(first("https://github.com/acme/app/pull/12")!.suggestions[0]!, /pull request/u);
  assert.match(first("https://github.com/acme/app/issues/3")!.suggestions[0]!, /issue/u);
  assert.match(first("https://docs.example.com/guide/start")!.suggestions[0]!, /project/u);
  assert.match(first("https://example.com/blog/post", "A post")!.suggestions[0]!, /Summarize this page/u);
  assert.match(first("file:///Users/me/report.pdf")!.suggestions[0]!, /PDF/u);
  assert.equal(first("about:blank"), null);
  assert.equal(first("chrome://settings"), null);
  assert.equal(first("not a url"), null);
  assert.ok(first("https://example.com/")!.tip.length > 0);
  for (const url of ["http://localhost:3000/", "https://example.com/a?token=SECRET#frag", "https://www.youtube.com/watch?v=abc"]) {
    assert.ok((first(url)!.suggestions).length <= 3);
    assert.ok(!first(url)!.suggestions.join(" ").includes("SECRET"), "nothing from the query reaches a suggestion");
  }
  // Page chips come first, then the other sources, four chips at most; nothing is sent by this code.
  assert.deepEqual(withWebPageSuggestions(["p1", "p2", "p3", "p4"], ["w1", "w2"]), ["w1", "w2", "p1", "p2"]);
  assert.deepEqual(withWebPageSuggestions(["p1"], []), ["p1"]);
  assert.deepEqual(withWebPageSuggestions(["a", "b"], ["a"]), ["a", "b"], "no duplicates");
});

test("the page context keeps only scheme, host and path, belongs to a workspace and is cleared with the pane (row 1906)", () => {
  assert.equal(pageContextUrl("https://example.com/p/q?token=SECRET#h"), "https://example.com/p/q");
  assert.equal(pageContextUrl("https://user:pw@example.com/x"), "https://example.com/x");
  assert.equal(pageContextUrl("about:blank"), null);
  assert.equal(pageContextUrl("data:text/html,hi"), null);
  const clear = setBrowserPageContext("pane-1", { workspaceKey: "/work/a", url: "https://example.com/x?a=1", title: "T" });
  assert.deepEqual(getBrowserPageContext("/work/a"), { workspaceKey: "/work/a", url: "https://example.com/x", title: "T" });
  assert.equal(getBrowserPageContext("/work/b"), null, "another workspace never sees it");
  const replaced = setBrowserPageContext("pane-1", { workspaceKey: "/work/a", url: "https://example.com/y", title: "U" });
  clear();
  assert.equal(getBrowserPageContext("/work/a")?.url, "https://example.com/y", "a stale cleanup does not remove the newer page");
  replaced();
  assert.equal(getBrowserPageContext("/work/a"), null);
});

test("the web page suggestions setting is on by default and validated (row 1906)", () => {
  assert.equal(resolvePromptSuggestionSettings(undefined).webPages, true);
  assert.equal(resolvePromptSuggestionSettings({ webPages: false }).webPages, false);
  assert.deepEqual(appSettingsPatchSchema.parse({ promptSuggestions: { webPages: false } }).promptSuggestions, { webPages: false });
  assert.equal(appSettingsPatchSchema.parse({ promptSuggestions: { webPages: "no" } }).promptSuggestions?.webPages, undefined, "a bad value reads as absent");
});
