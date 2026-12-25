// Browsing history of the built-in browser (specs/browser-pane-refresh-2026-10.md, row 1800).
// Run: pnpm exec tsx --test tests/browser-history-row1800.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  browserSearchUrl,
  recordBrowserVisit,
  removeBrowserHistoryRange,
  searchBrowserHistory,
  suggestBrowserHistory,
  type BrowserHistoryEntry,
} from "../packages/shared/src/browserHistory.ts";
import { acceptReportedVisit, createBrowserHistoryStore } from "../packages/desktop/src/main/browserView/browserHistoryStore.ts";
import { resolveAddressBarInput } from "../packages/ui/src/browserAddressInput.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

test("recording keeps one entry per page, strips credentials and fragments, redacts tokens and skips non-web pages", () => {
  let entries: BrowserHistoryEntry[] = [];
  entries = recordBrowserVisit(entries, { url: "https://user:pw@docs.example.com/guide#intro", title: " Guide  ", at: 1 });
  entries = recordBrowserVisit(entries, { url: "https://docs.example.com/guide", at: 2 });
  entries = recordBrowserVisit(entries, { url: "https://example.com/cb?token=abc123&x=1", title: "Callback", at: 3 });
  entries = recordBrowserVisit(entries, { url: "about:blank", at: 4 });
  entries = recordBrowserVisit(entries, { url: "file:///etc/hosts", at: 5 });
  entries = recordBrowserVisit(entries, { url: "data:text/html,hi", at: 6 });
  assert.equal(entries.length, 2);
  const guide = entries.find((entry) => entry.url === "https://docs.example.com/guide")!;
  assert.equal(guide.visitCount, 2);
  assert.equal(guide.title, "Guide");
  assert.deepEqual(guide.visits, [1, 2]);
  const callback = entries.find((entry) => entry.title === "Callback")!;
  assert.ok(!callback.url.includes("abc123"), callback.url);
  assert.equal(entries[0]!.title, "Callback", "newest first");
});

test("address bar suggestions come from history: address prefix, title words, then other matches", () => {
  let entries: BrowserHistoryEntry[] = [];
  for (const [url, title, at] of [
    ["https://github.com/orvlet", "Orvlet repository", 10],
    ["https://news.example.com/github-outage", "Outage report", 20],
    ["https://example.org/", "Github pages notes", 30],
    ["https://unrelated.dev/", "Nothing", 40],
  ] as const) entries = recordBrowserVisit(entries, { url, title, at });
  const result = suggestBrowserHistory(entries, "github").map((entry) => entry.url);
  assert.deepEqual(result, ["https://github.com/orvlet", "https://example.org/", "https://news.example.com/github-outage"]);
  assert.deepEqual(suggestBrowserHistory(entries, "   "), []);
  assert.deepEqual(suggestBrowserHistory(entries, "zzz"), []);
  assert.equal(suggestBrowserHistory(entries, "e", 2).length, 2);
  assert.deepEqual(searchBrowserHistory(entries, "outage report").map((entry) => entry.title), ["Outage report"]);
});

test("text that is not an address runs a web search; addresses and explicit schemes are not searched", () => {
  const url = (input: string) => resolveAddressBarInput(input);
  assert.deepEqual(url("example.com/docs"), { kind: "url", url: "https://example.com/docs" });
  assert.deepEqual(url("localhost:3000"), { kind: "url", url: "http://localhost:3000" });
  assert.deepEqual(url("http://127.0.0.1:8080/x"), { kind: "url", url: "http://127.0.0.1:8080/x" });
  assert.deepEqual(url("how to cook rice"), { kind: "search", url: "https://duckduckgo.com/?q=how%20to%20cook%20rice" });
  assert.deepEqual(url("cats"), { kind: "search", url: "https://duckduckgo.com/?q=cats" });
  assert.equal(url("javascript:alert(1)"), null, "a disallowed scheme is an error, never a search");
  assert.equal(url("   "), null);
  assert.equal(browserSearchUrl("a&b=c")!.endsWith("?q=a%26b%3Dc"), true);
  assert.equal(browserSearchUrl("x", "http://insecure.example/?q=%s"), null, "search templates must be https");
});

test("clearing by time range removes only visits inside the range", () => {
  const now = 100 * DAY;
  let entries: BrowserHistoryEntry[] = [];
  entries = recordBrowserVisit(entries, { url: "https://a.example/", title: "A", at: now - 10 * DAY });
  entries = recordBrowserVisit(entries, { url: "https://a.example/", at: now - 30 * 60_000 });
  entries = recordBrowserVisit(entries, { url: "https://b.example/", title: "B", at: now - 2 * HOUR });
  entries = recordBrowserVisit(entries, { url: "https://c.example/", title: "C", at: now - 40 * DAY });
  const urlsAfter = (range: "hour" | "day" | "week" | "month" | "all") =>
    removeBrowserHistoryRange(entries, range, now).map((entry) => entry.url).sort();
  assert.deepEqual(urlsAfter("hour"), ["https://a.example/", "https://b.example/", "https://c.example/"], "a stays: it has an older visit");
  const afterHour = removeBrowserHistoryRange(entries, "hour", now).find((entry) => entry.url === "https://a.example/")!;
  assert.deepEqual(afterHour.visits, [now - 10 * DAY]);
  assert.deepEqual(urlsAfter("day"), ["https://a.example/", "https://c.example/"]);
  assert.deepEqual(urlsAfter("week"), ["https://a.example/", "https://c.example/"]);
  assert.deepEqual(urlsAfter("month"), ["https://c.example/"]);
  assert.deepEqual(urlsAfter("all"), []);
});

test("the history store persists across restarts, removes, clears by range and moves an unreadable file aside", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-history-"));
  try {
    const filePath = join(dir, "browser-history.json");
    let clock = 10 * DAY;
    let changes = 0;
    const open = () => createBrowserHistoryStore({ filePath, now: () => clock, onChanged: () => void changes++ });
    const store = await open();
    store.record({ url: "https://one.example/", title: "One" });
    clock += 2 * HOUR;
    store.record({ url: "https://two.example/a?b=1", title: "Two" });
    store.record({ url: "chrome://settings" });
    store.setTitle({ url: "https://two.example/a?b=1", title: "Two renamed" });
    await store.flush();
    assert.equal(changes, 3, "invalid pages cause no write or broadcast");
    const reopened = await open();
    assert.deepEqual(reopened.list().map((entry) => entry.title), ["Two renamed", "One"]);
    clock += 90 * 60_000;
    reopened.record({ url: "https://three.example/" });
    reopened.clearRange("hour");
    assert.deepEqual(
      reopened.list().map((entry) => entry.url),
      ["https://two.example/a?b=1", "https://one.example/"],
      "only the visit from the last hour is cleared",
    );
    reopened.clearRange("day");
    assert.deepEqual(reopened.list(), [], "everything was visited within a day");
    reopened.record({ url: "https://four.example/" });
    reopened.remove("https://four.example/");
    assert.deepEqual(reopened.list(), []);
    await reopened.flush();
    assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")).entries, []);
    await writeFile(filePath, "{not json", "utf8");
    const fresh = await open();
    assert.deepEqual(fresh.list(), []);
    assert.ok((await readdir(dir)).some((name) => name.startsWith("browser-history.json.unreadable-")), "the unreadable file is kept aside");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a visit reported by a tab is recorded once and passed to the activity timeline only when valid", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-history-"));
  try {
    const store = await createBrowserHistoryStore({ filePath: join(dir, "h.json") });
    const passed: unknown[] = [];
    assert.equal(acceptReportedVisit(store, { url: "https://docs.example.com/a?x=1", title: "A", extra: "ignored" }, (visit) => passed.push(visit)), true);
    assert.deepEqual(passed, [{ url: "https://docs.example.com/a?x=1", title: "A" }]);
    for (const bad of [null, "x", {}, { url: 5 }, { url: "about:blank" }, { url: "file:///etc/hosts" }]) assert.equal(acceptReportedVisit(store, bad, (visit) => passed.push(visit)), false);
    assert.equal(passed.length, 1);
    assert.equal(store.list().length, 1);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
