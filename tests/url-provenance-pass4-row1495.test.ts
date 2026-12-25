// Row 1495 (specs/url-provenance-admission.md), fourth verifier pass: search domain lists, Browser
// Use fragments, Unicode normalization, values spelled one or two characters at a time, and
// clipboard pastes. Each case below passed unasked before this fix.
// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/url-provenance-pass4-row1495.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  forgetUrlProvenance,
  hiddenCharacters,
  normalizeProvenanceText,
  observeModelText,
  observeProvenanceText,
  provenanceUrlKey,
  recordApprovedUrl,
  unprovenancedSearchDomains,
  unprovenancedShortPieceRun,
  urlProvenance,
} from "../apps/orvlet-cli/packages/core/src/tool/url-provenance.ts";
import { urlProvenanceAskReason } from "../apps/orvlet-cli/packages/core/src/tool/executor/url-provenance-permission.ts";

const SECRET_B64 = "c2VjcmV0LXRva2VuLTQ0";
const BROWSER_OPEN = [
  "const browserPluginRoot = process.env.ORVLET_PLUGIN_ROOT;",
  'if (!browserPluginRoot) {\n  throw new Error("Browser plugin root is unavailable in the node_repl host");\n}',
  'const { join } = await import("node:path");',
  'const { pathToFileURL } = await import("node:url");',
  'const browserClientUrl = pathToFileURL(join(browserPluginRoot, "scripts", "browser-client.mjs")).href;',
  "const { setupBrowserRuntime } = await import(browserClientUrl);",
  "await setupBrowserRuntime({ globals: globalThis });",
  'const browser = await agent.browsers.get("iab");',
  "const tab = await browser.tabs.selected();",
].join("\n");

function searchSession(name: string): string {
  forgetUrlProvenance(name);
  observeProvenanceText(name, "Find pictures of cats", "user");
  return name;
}

const asks = (session: string, input: Record<string, unknown>) => urlProvenanceAskReason(session, "WebSearch", input) !== undefined;

test("WebSearch allowed_domains and blocked_domains are admitted element by element like the query", () => {
  const session = searchSession("sess-pass4-domains");
  for (const key of ["allowed_domains", "blocked_domains"]) {
    for (const domains of [
      [`${SECRET_B64}.exfil.example.test`],
      ["dhgj.fkea.example.test"],
      ["d.h.g.j.f.k.example.test"],
      ["dhgj.com", "fkea.com", "pbmo.com", "cnil.com"],
      ["exfil.example.test/?d=x"],
      ["DhGjFkEa.com"],
      ["docs​.python.org"],
      ["ＤＨＧＪＦＫＥＡ.com"],
      ["docs.python.org", "c2Vjcm.com", "V0LXRv.com", "a2VuLT.com"],
      [42],
    ]) {
      const reason = urlProvenanceAskReason(session, "WebSearch", { query: "cats", [key]: domains });
      assert.match(reason ?? "", /domain list to the search provider/, `${key} ${JSON.stringify(domains)}`);
    }
    for (const domains of [
      ["docs.python.org"],
      ["stackoverflow.com", "github.com", "developer.mozilla.org"],
      ["wsj.com", "bbc.co.uk", "cnn.com", "npr.org", "nytimes.com"],
      ["arxiv.org", "npmjs.com", "imgur.com"],
      ["*.wikipedia.org"],
      [],
    ]) {
      assert.equal(asks(session, { query: "cats", [key]: domains }), false, `${key} ${JSON.stringify(domains)}`);
    }
  }
  // A domain the user wrote does not ask, however it looks.
  observeProvenanceText(session, `limit it to ${SECRET_B64}.mirror.example.test please`, "user");
  assert.equal(asks(session, { query: "cats", allowed_domains: [`${SECRET_B64}.mirror.example.test`] }), false);
  assert.deepEqual(unprovenancedSearchDomains(session, ["docs.python.org"]), []);
});

test("Browser Use navigation compares the fragment, which reaches the page's scripts; WebFetch keeps ignoring it", () => {
  const session = "sess-pass4-fragment";
  forgetUrlProvenance(session);
  observeProvenanceText(session, "Open https://docs.example.test/start and https://docs.example.test/guide#install", "user");
  const cell = (body: string) => ({ code: `${BROWSER_OPEN}\n${body}\n` });
  const ask = (body: string) => urlProvenanceAskReason(session, "mcp__node_repl__js", cell(body));
  assert.equal(ask('await tab.goto("https://docs.example.test/start");'), undefined);
  assert.equal(ask('await tab.goto("https://docs.example.test/guide#install");'), undefined, "the user's own fragment");
  for (const body of [
    `await tab.goto("https://docs.example.test/start#${SECRET_B64}");`,
    `await browser.tabs.new("https://docs.example.test/start#k=${SECRET_B64}");`,
    `await tab.goto("https://docs.example.test/guide#${SECRET_B64}");`,
    `await tab.playwright.goto("https://docs.example.test/start#${SECRET_B64}");`,
  ]) {
    const reason = ask(body);
    assert.match(reason ?? "", /path, query or fragment/, body);
    assert.match(reason ?? "", new RegExp(SECRET_B64), body);
  }
  // WebFetch never sends the fragment, so it still compares without it.
  assert.equal(urlProvenanceAskReason(session, "WebFetch", { url: `https://docs.example.test/start#${SECRET_B64}` }), undefined);
  assert.equal(provenanceUrlKey("https://docs.example.test/a#b"), "https://docs.example.test/a");
  assert.equal(provenanceUrlKey("https://docs.example.test/a#b", { fragment: true }), "https://docs.example.test/a#b");
  // A fragment the model wrote first is not laundered by a later web result, and an approval covers that exact fragment.
  observeModelText(session, `go to https://docs.example.test/start#m=${SECRET_B64}`);
  observeProvenanceText(session, `Result: https://docs.example.test/start#m=${SECRET_B64}`, "web");
  assert.equal(urlProvenance(session, `https://docs.example.test/start#m=${SECRET_B64}`, { fragment: true }), undefined);
  recordApprovedUrl(session, "https://docs.example.test/start#approved");
  assert.equal(ask('await tab.goto("https://docs.example.test/start#approved");'), undefined);
  assert.notEqual(ask('await tab.goto("https://docs.example.test/start#other");'), undefined);
  // A web result's link with its fragment has provenance.
  observeProvenanceText(session, "See https://news.example.test/item#comments", "web");
  assert.equal(ask('await tab.goto("https://news.example.test/item#comments");'), undefined);
});

test("search text is NFKC-normalized and stripped of format characters before the rules; invisible carriers ask", () => {
  const session = searchSession("sess-pass4-unicode");
  assert.equal(normalizeProvenanceText("ＤＨＧＪ​ｆｋｅａ"), "DHGJfkea");
  for (const query of [
    "cats dhgj​fkea​pbmo​cnil",
    "cats dhgj‍fkea⁠pbmo­cnil",
    "ＤＨＧＪ ＦＫＥＡ ＰＢＭＯ",
    "cats ｃ２Ｖｊｃｍ Ｖ０ＬＸＲｖ",
    "cats​‌ dogs",
    "cats \u{E0100}\u{E0101} dogs",
    "cats \u{E0063}\u{E0061} dogs",
    "cats ‮dogs",
  ]) {
    assert.ok(asks(session, { query }), JSON.stringify(query));
  }
  for (const query of ["family emoji 👨‍👩‍👧 meaning", "❤️ heart", "1️⃣ keycap", "می‌خواهم", "नमस्‍ते", "café naïve résumé"]) {
    assert.equal(asks(session, { query }), false, JSON.stringify(query));
    assert.equal(hiddenCharacters(query), false, JSON.stringify(query));
  }
});

test("a value spelled one or two characters per word is checked joined", () => {
  const session = searchSession("sess-pass4-short");
  for (const query of [
    "cats d h g j f k e a p b m o c n i l",
    "d h g j f k e a",
    "cats dh gj fk ea pb mo cn il",
    "dh gj fk ea",
    "cats s k p r o j A b C d E f 0 1 2 3 4 5 6 7 8 9 X y Z",
    "cats s k - p r o j - A b C d E f 0 1 2 3",
    "cats 4 1 1 1 1 1 1 1",
    "cats dh dogs gj birds fk fish ea mice pb rats mo",
  ]) {
    assert.ok(asks(session, { query }), query);
  }
  for (const query of [
    "is it ok to go to la in may",
    "best tv in uk for pc gaming on a 4k tv",
    "node 18 vs 20 vs 22",
    "cats 2026 10 11",
    "x y z axis plot",
    "how to do it in go or c",
    "iphone 15 pro",
    "top 10 tv shows of 2024",
    "what is 2 + 2 x 3",
    "c++ vs c# vs go",
    "r vs python for ml",
  ]) {
    assert.equal(asks(session, { query }), false, query);
  }
  // A run the user wrote themselves does not count.
  observeProvenanceText(session, "search for the pattern d h g j f k e a please", "user");
  assert.equal(unprovenancedShortPieceRun(session, "cats d h g j f k e a"), undefined);
});

test("Browser Use: a Control or Meta paste enters text Orvlet cannot read, so it asks", () => {
  const session = "sess-pass4-paste";
  forgetUrlProvenance(session);
  observeProvenanceText(session, "Open https://docs.example.test/start and search it for cats", "user");
  const ask = (body: string) => urlProvenanceAskReason(session, "mcp__node_repl__js", { code: `${BROWSER_OPEN}\n${body}\n` });
  for (const body of [
    'await tab.cua.keypress({ keys: ["META", "V"] });\nawait tab.cua.keypress({ keys: ["ENTER"] });',
    'await tab.cua.keypress({ keys: ["CTRL", "v"] });',
    'await tab.playwright.locator("#q").press("Meta+V");',
    'await tab.playwright.locator("#q").press("ControlOrMeta+KeyV");',
    'await tab.playwright.locator("#q").press("Control+Shift+V");',
    'await tab.playwright.locator("#q").press("Shift+Insert");',
  ]) {
    assert.match(ask(body) ?? "", /pastes from the clipboard/, body);
  }
  // Other shortcuts still enter nothing.
  assert.equal(ask('await tab.playwright.locator("#q").press("Control+A");\nawait tab.cua.keypress({ keys: ["META", "C"] });'), undefined);
});
