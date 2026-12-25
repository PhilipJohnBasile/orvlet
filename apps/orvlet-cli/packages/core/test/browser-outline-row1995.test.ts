// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/browser-outline-row1995.test.ts
// Row 1995 (specs/browser-use.md, "Structure-first page observation"): the default look at a page is a
// compact bounded outline; pixels come only from an explicit screenshot call.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type { BrowserCommand, BrowserCommandResult, BrowserSnapshot } from "@orvlet/contracts/browser-control";
import type { SessionId, TurnId } from "@orvlet/contracts";
import { consumeBrowserTurnState, recordBrowserTurnToolResult } from "../src/repl/browser-turn-state.ts";
import { Tab } from "../src/browser-client/facade.ts";
import { loadBrowserApiManifest } from "../src/browser-client/manifest.ts";
import { OUTLINE_DEFAULT_MAX_CHARS, buildOutline } from "../src/browser-client/outline.ts";

// Real output of the managed snapshot collector on test/fixtures/outline-shop.html (1280x800, 40 products).
const fixture = async () => JSON.parse(await readFile(new URL("./fixtures/outline-shop-snapshot.json", import.meta.url), "utf8")) as BrowserSnapshot;
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");

function tabWith(snapshot: BrowserSnapshot) {
  const commands: BrowserCommand[] = [];
  const tab = new Tab(async (command): Promise<BrowserCommandResult> => {
    commands.push(command);
    if (command.method === "snapshot") return { ok: true, elapsedMs: 1, snapshot };
    if (command.method === "screenshot") return { ok: true, elapsedMs: 1, image: { base64: PNG.toString("base64"), mimeType: "image/png" } };
    return { ok: true, elapsedMs: 1 };
  });
  return { tab, commands };
}

test("outline sends only the snapshot command, is bounded and far smaller than the full snapshot", async () => {
  const snapshot = await fixture();
  const full = JSON.stringify(snapshot).length;
  const { tab, commands } = tabWith(snapshot);
  const outline = await tab.outline();
  assert.deepEqual(commands.map((command) => command.method), ["snapshot"]);
  assert.ok(outline.chars <= OUTLINE_DEFAULT_MAX_CHARS);
  assert.equal(outline.truncated, true);
  assert.ok(outline.chars * 10 < full, `outline ${outline.chars} chars vs snapshot ${full}`);
  assert.match(outline.text, /link\[e\d+\] "Men" -> \/men/u);
  assert.match(outline.text, /button\[e\d+\] "Sign in" disabled/u);
  assert.ok(outline.refs.length > 5 && outline.refs.every((entry) => /^e\d+$/u.test(entry.ref)));
  assert.equal(outline.title, snapshot.title);
});

test("secrets stay masked and containers do not repeat their children's text", async () => {
  const snapshot = await fixture();
  const outline = buildOutline(snapshot, { maxChars: 20000, maxItems: 500 });
  assert.equal(outline.text.includes("fixture-secret"), false);
  assert.match(outline.text, /textbox\[e\d+\] "pw" value="\[REDACTED\]"/u);
  assert.equal(/^\s*(body|ul|li)\b/mu.test(outline.text), false);
  assert.equal(/^\s*main "/mu.test(outline.text), false);
  assert.equal(outline.text.split("\n").every((line) => line.length <= 160), true);
});

test("limits are honored and viewportOnly keeps only visible nodes", async () => {
  const snapshot = await fixture();
  const small = buildOutline(snapshot, { maxItems: 5 });
  assert.equal(small.itemCount, 5);
  assert.equal(small.truncated, true);
  const everything = buildOutline(snapshot, { maxChars: 20000, maxItems: 500 });
  const visible = buildOutline(snapshot, { maxChars: 20000, maxItems: 500, viewportOnly: true });
  assert.ok(visible.itemCount < everything.itemCount);
  assert.equal(buildOutline({ ...snapshot, dom: [], elements: [], truncated: false }).text, "");
  const { tab } = tabWith(snapshot);
  for (const bad of [{ maxItems: 0 }, { maxItems: 501 }, { maxChars: 10 }, { maxChars: 20001 }, { viewportOnly: "yes" as never }]) {
    await assert.rejects(tab.outline(bad), TypeError);
  }
});

test("pixels only on request: ref, rectangle, viewport; ref cannot be combined", async () => {
  const { tab, commands } = tabWith(await fixture());
  assert.deepEqual(Buffer.from(await tab.screenshot({ ref: "e16" })), PNG);
  await tab.screenshot({ clip: { x: 0, y: 0, width: 100, height: 50 } });
  await tab.screenshot();
  assert.deepEqual(commands, [
    { method: "screenshot", ref: "e16" },
    { method: "screenshot", clip: { x: 0, y: 0, width: 100, height: 50 } },
    { method: "screenshot" },
  ]);
  await assert.rejects(tab.screenshot({ ref: "e1", fullPage: true }), TypeError);
  await assert.rejects(tab.screenshot({ ref: "e1", clip: { x: 0, y: 0, width: 1, height: 1 } }), TypeError);
  await assert.rejects(tab.screenshot({ ref: "" }), TypeError);
});

test("acting commands no longer mark the turn for the end-of-turn screenshot", () => {
  const sessionId = "row1995-session" as SessionId;
  const turnId = "row1995-turn" as TurnId;
  // The meta an acting command (click/navigate/...) result carries; recording it must not set a candidate.
  recordBrowserTurnToolResult({
    output: { _meta: { "orvlet/browserTurnScreenshot": { browserGeneration: 3, browserId: "iab", tabId: "t1" } } },
    sessionId,
    toolName: "mcp__node_repl__js",
    turnId,
  });
  assert.equal(consumeBrowserTurnState(sessionId, turnId)?.candidate, undefined);
});

test("the manifest exposes outline through the existing snapshot command", async () => {
  const manifest = JSON.stringify(await loadBrowserApiManifest());
  assert.match(manifest, /"name":"outline"/u);
});
