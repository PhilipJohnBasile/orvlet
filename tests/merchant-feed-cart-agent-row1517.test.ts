// Row 1517 (specs/merchant-feed-cart.md): merchant_feeds through the real protocol agent (stdio
// protocol, real tool executor and permission flow) in the default mode. A scripted model compares
// the fixture feeds and builds a cart; neither call asks (the tool is read-only), the results reach
// the model wrapped as untrusted data with the no-purchase notice, and no socket outside loopback
// is attempted (the feeds carry merchant links and a page with embedded instructions).
// Run: pnpm exec tsx --test tests/merchant-feed-cart-agent-row1517.test.ts
import assert from "node:assert/strict";
import { cp } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runScriptedAgent, type ScriptedStep } from "./fixtures/rescope-protocol-agent.ts";

const FIXTURES = new URL("./fixtures/merchant-feeds/", import.meta.url);
const FEEDS = [
  { path: "feeds/trail-outfitters-products.tsv", merchant: "Trail Outfitters" },
  { path: "feeds/trail-outfitters-promotions.csv", merchant: "Trail Outfitters" },
  { path: "feeds/peak-gear.xml" },
  { path: "feeds/city-running.json" },
  { path: "feeds/summit-shop-summit-lite.html" },
];
const AS_OF = "2026-10-17T12:00:00Z";

const steps: ScriptedStep[] = [
  { label: "compare boots", call: { name: "merchant_feeds", arguments: { action: "compare", feeds: FEEDS, as_of: AS_OF, query: "trailmaster" } } },
  {
    label: "build the cart",
    call: {
      name: "merchant_feeds",
      arguments: { action: "cart", feeds: FEEDS, as_of: AS_OF, items: [{ offer: "Trail Outfitters:TO-100", quantity: 1 }, { offer: "Trail Outfitters:TO-200", quantity: 1 }, { offer: "Trail Outfitters:TO-300", quantity: 1 }] },
    },
  },
];

test("row 1517: compare and cart run read-only through the real agent; nothing is fetched or bought", { timeout: 150_000 }, async () => {
  const run = await runScriptedAgent({
    steps,
    mode: "default",
    userText: "Compare the Trailmaster boots in my feeds and draft a cart with the boots and the Ridge Runner.",
    prepareHome: async (home) => {
      await cp(FIXTURES, join(home.workspace, "feeds"), { recursive: true });
    },
  });
  assert.ok(run.offeredTools.includes("merchant_feeds"), run.offeredTools.join(", "));
  assert.deepEqual(run.prompts, [], "a read-only feed comparison never asks");
  const [compare, cart] = run.toolResults;
  assert.match(compare!, /<untrusted-web-content tool="merchant_feeds">/u);
  assert.match(compare!, /Trail Outfitters:TO-100 \[color: Brown, size: 10\]: 129\.00 USD \(sale; regular 149\.00 USD\)/u);
  assert.match(compare!, /Peak Gear:PG-77/u);
  assert.match(compare!, /promotion FALL15/u);
  assert.match(cart!, /Cart draft for Trail Outfitters \(USD\)/u);
  assert.match(cart!, /Promotion FALL15 "15% off Trailmaster boots": −19\.35 USD \(code FALL15\)/u);
  assert.match(cart!, /Total before taxes: 206\.60 USD/u);
  assert.match(cart!, /merchant checkout https:\/\/trail\.example\/checkout\?item=TO-100/u);
  assert.match(cart!, /Not added: Trail Outfitters:TO-300 — out of stock/u);
  assert.match(cart!, /Orvlet has not placed an order, reserved stock, signed in or paid/u);
  assert.deepEqual(run.externalAttempts, [], "no merchant was contacted");
  console.log(JSON.stringify({ prompts: run.prompts.length, externalAttempts: run.externalAttempts }, null, 2));
});
