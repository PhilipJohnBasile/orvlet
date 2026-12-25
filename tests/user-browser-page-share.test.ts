// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/user-browser-page-share.test.ts
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { UserChromeExtensionBridge, decodeExtensionPairingCode, userChromeExtensionId } from "../packages/desktop/src/main/realChrome/userChromeExtensionBridge.ts";
import { UserBrowserPageChannel } from "../packages/desktop/src/main/realChrome/userChromePageShare.ts";
import { userChromeExtensionInboundMessageSchema } from "../packages/desktop/src/main/realChrome/userChromeExtensionProtocol.ts";
import { filterTabMentions, mentionContext, shareDraft, tabMention, withPageText } from "../packages/ui/src/mentions/userBrowserMentions.ts";

const extensionDirectory = join(import.meta.dirname, "../packages/desktop/resources/orvlet-chrome-extension");

test("channel correlates requests with a fake bridge transport", async () => {
  const posted: any[] = [];
  const channel = new UserBrowserPageChannel({ post: (m) => (posted.push(m), true) });
  const tabs = channel.listTabs();
  assert.deepEqual(posted[0], { type: "pageRequest", id: 1, op: "listTabs" });
  channel.handle({ type: "pageResponse", id: 1, tabs: [{ tabId: 5, title: "A", url: "https://a.test/" }] });
  assert.equal((await tabs)[0]?.tabId, 5);
  const text = channel.tabText(5);
  assert.deepEqual(posted[1], { type: "pageRequest", id: 2, op: "tabText", tabId: 5 });
  channel.handle({ type: "pageResponse", id: 2, error: "This page cannot be read." });
  await assert.rejects(text, /cannot be read/u);
  channel.handle({ type: "pageResponse", id: 99, tabs: [] });
});

test("channel times out, rejects on disconnect, reports no transport, and fans out shares", async () => {
  const slow = new UserBrowserPageChannel({ post: () => true }, 10);
  await assert.rejects(slow.listTabs(), /did not answer/u);
  const open = new UserBrowserPageChannel({ post: () => true });
  const pending = open.listTabs();
  open.closeAll();
  await assert.rejects(pending, /disconnected/u);
  const closed = new UserBrowserPageChannel({ post: () => false });
  await assert.rejects(closed.listTabs(), /Connect the Orvlet browser extension/u);
  const seen: unknown[] = [];
  open.onShare((e) => seen.push(e));
  open.handle({ type: "pageShare", kind: "ask", page: { title: "T", url: "https://t.test/" } });
  assert.deepEqual(seen, [{ kind: "ask", page: { title: "T", url: "https://t.test/" } }]);
});

test("protocol rejects oversized or unknown page fields", () => {
  const ok = userChromeExtensionInboundMessageSchema.safeParse({ type: "pageShare", kind: "selection", page: { title: "t", url: "https://x.test", text: "hi" } });
  assert.ok(ok.success);
  for (const bad of [
    { type: "pageShare", kind: "selection", page: { title: "t", url: "u", text: "x".repeat(100_001) } },
    { type: "pageShare", kind: "other", page: { title: "t", url: "u" } },
    { type: "pageShare", kind: "ask", page: { title: "t", url: "u", extra: 1 } },
    { type: "pageResponse", id: 1, tabs: [{ tabId: -1, title: "t", url: "u" }] },
  ]) assert.equal(userChromeExtensionInboundMessageSchema.safeParse(bad).success, false);
});

test("real loopback round trip: tabs, text and shares reach Main only from the paired extension", async (t) => {
  const bridge = new UserChromeExtensionBridge({ extensionDirectory });
  t.after(() => bridge.dispose());
  assert.equal(bridge.getPageChannel(), null);
  const shares: unknown[] = [];
  bridge.onPageShare((s) => shares.push(s));
  const pairing = await bridge.preparePairing();
  const details = decodeExtensionPairingCode(pairing.pairingCode);
  const id = await userChromeExtensionId(extensionDirectory);
  const socket = new WebSocket(details.endpoint, { origin: `chrome-extension://${id}` });
  const incoming: any[] = [];
  socket.on("message", (raw) => incoming.push(JSON.parse(raw.toString())));
  await new Promise<void>((resolve, reject) => { socket.once("open", resolve); socket.once("error", reject); });
  socket.send(JSON.stringify({ type: "hello", version: 1, token: details.token, extensionVersion: "1.0.0" }));
  while (incoming.length < 1) await new Promise((r) => setTimeout(r, 5));
  const channel = bridge.getPageChannel();
  assert.ok(channel);
  const tabs = channel.listTabs();
  while (incoming.length < 2) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(incoming[1], { type: "pageRequest", id: 1, op: "listTabs" });
  socket.send(JSON.stringify({ type: "pageResponse", id: 1, tabs: [{ tabId: 3, title: "Docs", url: "https://d.test/" }] }));
  assert.equal((await tabs).length, 1);
  socket.send(JSON.stringify({ type: "pageShare", kind: "selection", page: { title: "Docs", url: "https://d.test/", text: "hello" } }));
  while (shares.length < 1) await new Promise((r) => setTimeout(r, 5));
  const pending = channel.listTabs();
  socket.close();
  await assert.rejects(pending);
  assert.equal(bridge.getPageChannel(), null);
});

test("UI model: tab mentions carry text only after opt-in, and drafts quote shares", () => {
  const tab = { tabId: 3, title: "", url: "https://docs.test/x" };
  assert.equal(tabMention(tab).label, "docs.test");
  assert.equal(filterTabMentions([tab, { tabId: 4, title: "Other", url: "https://o.test" }], "other").length, 1);
  const m = tabMention({ ...tab, title: "Docs" });
  assert.equal(mentionContext(m), "Browser tab: Docs\nhttps://docs.test/x");
  const full = withPageText(m, { title: "Docs", url: tab.url, text: "body", truncated: true });
  assert.match(mentionContext(full), /body\n\n\[Page text truncated\.\]/u);
  assert.equal(shareDraft({ kind: "selection", page: { title: "Docs", url: tab.url, text: "a\nb" } }), "Docs\nhttps://docs.test/x\n\n> a\n> b\n\n");
  assert.equal(shareDraft({ kind: "ask", page: { title: "Docs", url: tab.url } }), "Ask about this page: Docs\nhttps://docs.test/x\n\n");
});
