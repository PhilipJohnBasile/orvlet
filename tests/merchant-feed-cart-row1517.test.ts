// Row 1517 (specs/merchant-feed-cart.md): merchant_feeds through the real tool handler on feed
// fixtures for four merchants (tests/fixtures/merchant-feeds): a TSV product feed and a promotion
// CSV (Trail Outfitters), an RSS feed with g:shipping groups (Peak Gear), a JSON feed (City Running)
// and a saved product page with schema.org JSON-LD (Summit Shop). The feed files get fixed
// modification times so freshness is deterministic; every expected price was computed by hand.
// Run: pnpm exec tsx --test tests/merchant-feed-cart-row1517.test.ts
import assert from "node:assert/strict";
import { cp, mkdtemp, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { NodeFileSystemAdapter } from "../apps/orvlet-cli/packages/adapters/src/fs/index.ts";
import { merchantFeedsToolEntry } from "../apps/orvlet-cli/packages/core/src/tool/handlers/merchant-feeds.ts";
import { parseMoney } from "../apps/orvlet-cli/packages/core/src/tool/merchant/money.ts";
import type { ToolExecutionContext } from "../apps/orvlet-cli/packages/core/src/tool/types.ts";
import type { MerchantFeedsOutput, MerchantProduct } from "../apps/orvlet-cli/packages/contracts/src/tools/merchant-feeds.ts";

const FIXTURES = new URL("./fixtures/merchant-feeds/", import.meta.url);
const AS_OF = "2026-10-17T12:00:00Z";
const AS_OF_MS = Date.parse(AS_OF);
const FEEDS = [
  { path: "feeds/trail-outfitters-products.tsv", merchant: "Trail Outfitters" },
  { path: "feeds/trail-outfitters-promotions.csv", merchant: "Trail Outfitters" },
  { path: "feeds/peak-gear.xml" },
  { path: "feeds/city-running.json" },
  { path: "feeds/summit-shop-summit-lite.html" },
];

async function workspace(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-row1517-"));
  await cp(FIXTURES, join(root, "feeds"), { recursive: true });
  const hoursAgo = (hours: number) => new Date(AS_OF_MS - hours * 3_600_000);
  for (const [name, hours] of [
    ["trail-outfitters-products.tsv", 1],
    ["trail-outfitters-promotions.csv", 1],
    ["peak-gear.xml", 72],
    ["city-running.json", 2],
    ["summit-shop-summit-lite.html", 3],
  ] as const) {
    await utimes(join(root, "feeds", name), hoursAgo(hours), hoursAgo(hours));
  }
  return root;
}

function contextFor(root: string): ToolExecutionContext {
  return {
    toolCallId: `call_${Math.random().toString(36).slice(2)}`,
    traceId: "trace" as never,
    abortSignal: new AbortController().signal,
    fileSystemPort: new NodeFileSystemAdapter(),
    readFileState: new Map(),
    workingDirectory: root,
    workspaceRoot: root,
    sessionId: "session" as never,
  };
}

async function run(root: string, input: Record<string, unknown>): Promise<MerchantFeedsOutput> {
  const output = await merchantFeedsToolEntry.handler({ feeds: FEEDS, as_of: AS_OF, ...input }, contextFor(root));
  assert.ok(output && typeof output === "object" && (output as { result?: unknown }).result !== false, JSON.stringify(output));
  return output as MerchantFeedsOutput;
}

function only(output: MerchantFeedsOutput): MerchantProduct {
  assert.equal(output.products.length, 1, output.products.map((product) => product.title).join(", "));
  return output.products[0]!;
}

test("row 1517: prices parse with their currency or are refused", () => {
  assert.deepEqual(parseMoney("149.00 USD"), { minor: 14900, currency: "USD" });
  assert.deepEqual(parseMoney("USD 1,299.99"), { minor: 129999, currency: "USD" });
  assert.deepEqual(parseMoney("1.299,99 EUR"), { minor: 129999, currency: "EUR" });
  assert.deepEqual(parseMoney("1200 JPY"), { minor: 1200, currency: "JPY" }, "JPY has no minor unit");
  assert.deepEqual(parseMoney({ value: "84.50", currency: "USD" }), { minor: 8450, currency: "USD" });
  assert.ok("error" in parseMoney("abc USD"));
  assert.ok("error" in parseMoney("15.00"), "no currency is never guessed");
  assert.ok("error" in parseMoney("15.00 XYZ"));
});

test("row 1517: compare matches one product across merchants by GTIN and applies sales by date", async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = await run(root, { action: "compare", query: "trailmaster" });
  assert.deepEqual(
    output.sources.map((source) => [source.file, source.kind, source.format, source.merchant, source.entries, source.skipped]),
    [
      ["feeds/trail-outfitters-products.tsv", "products", "delimited", "Trail Outfitters", 3, 1],
      ["feeds/trail-outfitters-promotions.csv", "promotions", "delimited", "Trail Outfitters", 4, 0],
      ["feeds/peak-gear.xml", "products", "xml", "Peak Gear", 2, 0],
      ["feeds/city-running.json", "products", "json", "City Running", 1, 0],
      ["feeds/summit-shop-summit-lite.html", "products", "html", "Summit Shop", 1, 0],
    ],
  );
  assert.deepEqual(output.skipped, [{ source: { file: "feeds/trail-outfitters-products.tsv", line: 5 }, reason: 'product TO-400: price "abc USD" is not a number' }]);
  const product = only(output);
  assert.equal(product.gtin, "00012345678905");
  assert.deepEqual(product.offers.map((offer) => offer.offer), ["Trail Outfitters:TO-100", "Peak Gear:PG-77"], "GTINs with and without leading zeros match; cheapest landed first");
  const [trail, peak] = product.offers;
  assert.deepEqual(trail!.price, { amount: 129, currency: "USD" });
  assert.deepEqual(trail!.regularPrice, { amount: 149, currency: "USD" });
  assert.equal(trail!.sale?.applied, true);
  assert.deepEqual(trail!.landed, { amount: 129, currency: "USD" }, "the price reaches the free-shipping threshold of 100 USD");
  assert.deepEqual(trail!.promotions.map((promotion) => promotion.id), ["FALL15", "TEN-OFF-150", "SHIPFREE"], "the expired OLD20 is not eligible");
  assert.equal(trail!.promotions[0]!.code, "FALL15");
  assert.equal(trail!.checkoutLink, "https://trail.example/checkout?item=TO-100");
  assert.equal(trail!.delivery, "ships in 1–2 business days; transit time not stated");
  assert.equal(trail!.stale, null);
  assert.deepEqual(trail!.source, { file: "feeds/trail-outfitters-products.tsv", line: 2 });
  assert.deepEqual(peak!.shipping, { cost: { amount: 5, currency: "USD" }, service: "Ground", freeOver: null }, "the cheapest US service of three groups");
  assert.equal(peak!.delivery, "4–6 business days (handling 1–1, transit 3–5)");
  assert.match(peak!.stale ?? "", /3 days old/u);
  assert.equal(peak!.promotions.length, 0, "another merchant's promotions never apply");
  assert.deepEqual(product.differences, ["Prices differ: 129.00 USD to 139.00 USD.", "Shipping differs between merchants."]);

  const canada = only(await run(root, { action: "compare", query: "trailmaster", ship_to: "CA" }));
  assert.deepEqual(canada.offers.find((offer) => offer.merchant === "Peak Gear")!.shipping?.cost, { amount: 12, currency: "USD" });
  assert.equal(canada.offers.find((offer) => offer.merchant === "Trail Outfitters")!.shipping, null, "shipping to CA is unknown for a US-only feed");
});

test("row 1517: an ended sale is not applied; brand+MPN matching across JSON and TSV", async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const product = only(await run(root, { action: "compare", query: "ridge runner" }));
  assert.deepEqual(product.offers.map((offer) => [offer.offer, offer.price.amount, offer.landed?.amount]), [
    ["City Running:CR-5", 84.5, 84.5],
    ["Trail Outfitters:TO-200", 89, 96.95],
  ]);
  const ended = product.offers[1]!.sale!;
  assert.equal(ended.applied, false);
  assert.match(ended.note, /the sale ended 2026-09-30; not applied/u);
  const capped = await run(root, { action: "compare", query: "ridge runner", max_price: 90, currency: "USD" });
  assert.deepEqual(only(capped).offers.map((offer) => offer.offer), ["City Running:CR-5"], "max_price compares the landed price");
  const refused = (await merchantFeedsToolEntry.handler({ feeds: FEEDS, as_of: AS_OF, action: "compare", max_price: 90 }, contextFor(root))) as { result?: boolean; message?: string };
  assert.equal(refused.result, false);
  assert.match(refused.message!, /never converted/u);
});

test("row 1517: a saved product page is read from its JSON-LD; currencies stay apart and expired page prices are stale", async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const product = only(await run(root, { action: "compare", query: "summit lite" }));
  assert.deepEqual(product.offers.map((offer) => [offer.offer, offer.price.amount, offer.price.currency, offer.availability]), [
    ["Summit Shop:SS-SL2", 115, "EUR", "in_stock"],
    ["Peak Gear:PG-88", 120, "EUR", "preorder"],
  ]);
  const page = product.offers[0]!;
  assert.match(page.stale ?? "", /valid until 2026-10-01/u);
  assert.equal(page.shipping, null, "the page ships to DE only");
  assert.equal(page.delivery, "ships in 0–1 business days; transit time not stated", "handling is known; transit to US is not");
  const germany = only(await run(root, { action: "compare", query: "summit lite", ship_to: "DE" }));
  assert.equal(germany.offers[0]!.delivery, "1–4 business days (handling 0–1, transit 1–3)");
  assert.ok(product.differences.includes("Availability differs between merchants."));
  const text = merchantFeedsToolEntry.formatModelContent!(await run(root, { action: "compare", query: "summit lite" }));
  assert.match(text, /<untrusted-web-content tool="merchant_feeds">/u);
  assert.match(text, /fetched nothing and bought nothing/u);
});

test("row 1517: cart drafts per merchant — best single promotion, shipping estimate, refusals and checkout handoff", async (t) => {
  const root = await workspace();
  t.after(() => rm(root, { recursive: true, force: true }));
  const output = await run(root, {
    action: "cart",
    items: [
      { offer: "Trail Outfitters:TO-100", quantity: 1 },
      { offer: "Trail Outfitters:TO-200", quantity: 1 },
      { offer: "Trail Outfitters:TO-300", quantity: 2 },
      { offer: "Peak Gear:PG-77", quantity: 2 },
      { offer: "Nowhere:X-1", quantity: 1 },
    ],
  });
  assert.deepEqual(output.refused, [
    { offer: "Trail Outfitters:TO-300", reason: "out of stock in the feed; not added and nothing substituted" },
    { offer: "Nowhere:X-1", reason: "no offer with this reference is in the feeds; use an offer reference from a compare result" },
  ]);
  const [trail, peak] = output.carts;
  assert.equal(trail!.merchant, "Trail Outfitters");
  assert.deepEqual(trail!.lines.map((line) => [line.offer, line.quantity, line.unitPrice.amount, line.lineTotal.amount]), [
    ["Trail Outfitters:TO-100", 1, 129, 129],
    ["Trail Outfitters:TO-200", 1, 89, 89],
  ]);
  assert.deepEqual(trail!.subtotal, { amount: 218, currency: "USD" });
  assert.equal(trail!.promotion?.promotion.id, "FALL15", "15% of 129 (19.35) beats 10 off 150 and free shipping (7.95)");
  assert.deepEqual(trail!.promotion?.discount, { amount: 19.35, currency: "USD" });
  assert.deepEqual(trail!.shipping, { amount: 7.95, currency: "USD" }, "TO-200 has no free-shipping threshold, so shipping is charged");
  assert.deepEqual(trail!.total, { amount: 206.6, currency: "USD" });
  assert.equal(trail!.complete, true);
  assert.deepEqual(trail!.checkout, [
    { offer: "Trail Outfitters:TO-100", url: "https://trail.example/checkout?item=TO-100", kind: "checkout" },
    { offer: "Trail Outfitters:TO-200", url: "https://trail.example/p/to-200", kind: "product" },
  ]);
  assert.ok(trail!.warnings.some((warning) => /enter the code FALL15/u.test(warning)));

  assert.equal(peak!.merchant, "Peak Gear");
  assert.deepEqual(peak!.subtotal, { amount: 278, currency: "USD" });
  assert.equal(peak!.promotion, null);
  assert.deepEqual(peak!.shipping, { amount: 5, currency: "USD" });
  assert.deepEqual(peak!.total, { amount: 283, currency: "USD" });
  assert.equal(peak!.delivery, "4–6 business days (handling 1–1, transit 3–5)");
  assert.ok(peak!.warnings.some((warning) => /3 days old/u.test(warning)), "a stale feed is flagged in the cart");
  assert.match(output.notice, /Orvlet has not placed an order, reserved stock, signed in or paid/u);

  const single = await run(root, { action: "cart", items: [{ offer: "Trail Outfitters:TO-100", quantity: 1 }] });
  assert.deepEqual(single.carts[0]!.total, { amount: 109.65, currency: "USD" }, "129 − 19.35 reaches the 100 USD threshold, so shipping is free");
  assert.match(single.carts[0]!.shippingNote, /free-shipping threshold of 100\.00 USD/u);

  const shipFree = await run(root, { action: "cart", items: [{ offer: "Trail Outfitters:TO-200", quantity: 1 }] });
  assert.equal(shipFree.carts[0]!.promotion?.promotion.id, "SHIPFREE", "free shipping (7.95) is the best promotion for 89 USD");
  assert.deepEqual(shipFree.carts[0]!.shipping, { amount: 0, currency: "USD" });
  assert.deepEqual(shipFree.carts[0]!.total, { amount: 89, currency: "USD" });

  const unknown = await run(root, { action: "cart", items: [{ offer: "Summit Shop:SS-SL2", quantity: 1 }] });
  assert.equal(unknown.carts[0]!.complete, false, "no shipping to US makes the total incomplete");
  assert.match(unknown.carts[0]!.shippingNote, /Shipping to US is unknown/u);
  const text = merchantFeedsToolEntry.formatModelContent!(output);
  assert.match(text, /Checkout handoff \(the user opens these on the merchant's site\)/u);
  assert.match(text, /Total before taxes: 206\.60 USD/u);
  assert.match(text, /Never say that anything was ordered/u);
  assert.equal(merchantFeedsToolEntry.metadata.readOnly, true);
});
