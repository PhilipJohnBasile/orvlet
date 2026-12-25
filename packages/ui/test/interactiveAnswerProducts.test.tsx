// Shopping research cards (specs/shopping-research.md).
// Run with: cd packages/ui && pnpm exec tsx --test test/interactiveAnswerProducts.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { parseInteractiveAnswer } from "../src/visualization/interactiveAnswer.js";
import {
  bestOffer,
  buyingGuideMarkdown,
  checkConstraint,
  effectiveConstraints,
  moreLikeThisDraft,
  offerConflicts,
  offerStatuses,
  type ProductsComponent,
} from "../src/visualization/interactiveAnswerProductsModel.js";
import { InteractiveAnswerBlock } from "../src/visualization/InteractiveAnswerBlock.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";
import { HtmlWidgetScopeContext } from "../src/visualization/HtmlWidgetBlock.js";
import { AnswerFollowUpTargetContext, type AnswerFollowUpRequest } from "../src/visualization/InteractiveAnswerFollowUp.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";

const source = readFileSync(new URL("../../../tests/fixtures/learning-products.jsonl", import.meta.url), "utf8").trim();
const card = parseInteractiveAnswer(source).components[0] as ProductsComponent;
const NOW = Date.parse("2026-10-10T10:00:00Z");
const product = (id: string) => card.products.find((entry) => entry.id === id)!;

test("the fixture parses; invalid records are refused with their path", () => {
  assert.equal(card.type, "products");
  const base = JSON.parse(source) as { queryAt: string; constraints: Array<Record<string, unknown>>; products: Array<Record<string, unknown> & { offers: Array<Record<string, unknown>> }> };
  const broken = (change: (copy: typeof base) => void) => {
    const copy = structuredClone(base);
    change(copy);
    return parseInteractiveAnswer(JSON.stringify(copy)).errors.join(" ");
  };
  assert.match(broken((copy) => { copy.queryAt = "yesterday"; }), /queryAt/u);
  assert.match(broken((copy) => { copy.products[0]!.offers[0]!.currency = "usd"; }), /offers\.0\.currency/u);
  assert.match(broken((copy) => { copy.products[0]!.offers[0]!.stock = "plenty"; }), /offers\.0\.stock/u);
  assert.match(broken((copy) => { copy.products[0]!.offers[1]!.id = "a"; }), /Duplicate offer ID/u);
  assert.match(broken((copy) => { copy.constraints.push({ id: "dates", label: "Stay", kind: "dates", from: "2026-11-05", to: "2026-11-01" }); }), /end date is before/u);
  assert.match(broken((copy) => { copy.products[0]!.buyNow = true; }), /unexpected "buyNow"/u);
  assert.match(broken((copy) => { copy.products[0]!.image = { path: "https://x.example/a.png", alt: "a" }; }), /links are not loaded/u);
});

test("requirements are checked from facts; stale and out-of-stock offers do not count", () => {
  const constraints = effectiveConstraints(card, undefined);
  const trail = offerStatuses(product("trail"), constraints, NOW);
  assert.deepEqual(trail.map((status) => [status.offer.id, status.stale]), [["a", []], ["b", []], ["c", ["checked more than a day ago"]]]);
  assert.equal(bestOffer(trail, "USD")!.id, "a", "the cheaper offer is out of stock and the cheapest is stale");
  assert.deepEqual(constraints.map((constraint) => checkConstraint(product("trail"), constraint, trail)), ["pass", "pass", "pass", "pass"]);
  const ridge = offerStatuses(product("ridge"), constraints, NOW);
  assert.deepEqual(constraints.map((constraint) => checkConstraint(product("ridge"), constraint, ridge)), ["fail", "pass", "fail", "unknown"]);
  const summit = offerStatuses(product("summit"), constraints, NOW);
  assert.equal(checkConstraint(product("summit"), constraints[0]!, summit), "unknown", "a EUR offer is not compared with a USD budget");
  assert.deepEqual(offerConflicts(trail), ["Prices differ: $136.50 to $139.00.", "Stock differs between retailers."]);
  const lowered = effectiveConstraints(card, { constraints: { budget: { value: 130 } } });
  assert.equal(checkConstraint(product("trail"), lowered[0]!, trail), "fail");
  const withDates = { ...card, constraints: [...card.constraints!, { id: "stay", label: "Stay", kind: "dates" as const, from: "2026-11-01", to: "2026-11-03" }] };
  const datedOffer = { ...product("trail"), offers: [{ ...product("trail").offers[0]!, dates: { from: "2026-11-01", to: "2026-11-03" } }] };
  const sameDates = offerStatuses(datedOffer, effectiveConstraints(withDates, undefined), NOW);
  assert.deepEqual(sameDates[0]!.stale, []);
  const changed = offerStatuses(datedOffer, effectiveConstraints(withDates, { constraints: { stay: { to: "2026-11-04" } } }), NOW);
  assert.deepEqual(changed[0]!.stale, ["for 2026-11-01 to 2026-11-03, not the requested dates"], "changed dates invalidate the offer");
});

test("More like this drafts and the buying guide carry exact facts and no purchase", () => {
  const state = { rejected: ["ridge"], shortlisted: ["trail"], constraints: { budget: { value: 140 } } };
  const draft = moreLikeThisDraft(card, state, product("trail"));
  assert.match(draft, /^Find more products like Trailmaster Mid \(size: 10, color: Brown, fit: Regular and wide\)\./u);
  assert.match(draft, /Budget: at most \$140\.00/u);
  assert.match(draft, /Not interested in: Ridge GTX \(size: 10, color: Black\)\./u);
  const guide = buyingGuideMarkdown(card, state, NOW);
  assert.match(guide, /^# Buying guide: Waterproof hiking boots\n/u);
  assert.match(guide, /Nothing was bought and no merchant was contacted\./u);
  assert.match(guide, /## Shortlist\n\n### Synthetic Co Trailmaster Mid/u);
  assert.match(guide, /- Offer: Shop A, \$139\.00, In stock, checked 2026-10-10T08:30:00Z, https:\/\/shop-a\.example\/trail-10-brown/u);
  assert.match(guide, /- Offer: Shop C, \$99\.00, In stock, checked 2026-10-01T08:00:00Z — stale: checked more than a day ago/u);
  assert.match(guide, /## Not interested\n\n- Ridge GTX/u);
  assert.equal(guide.includes("Summit Lite"), false, "only the shortlist is in the guide");
});

const settle = () => act(async () => await new Promise((resolve) => setTimeout(resolve, 0)));

test("the card: edits re-check, feedback, one More like this draft, guide saved only on click", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const originalNow = Date.now;
  Date.now = () => NOW;
  const requests: AnswerFollowUpRequest[] = [];
  const saved: Array<{ name: string; text: string }> = [];
  const platform = {
    saveFile: async (payload: { data: ArrayBuffer; suggestedName: string }) => {
      saved.push({ name: payload.suggestedName, text: new TextDecoder().decode(payload.data) });
      return { success: true, path: `/tmp/${payload.suggestedName}` };
    },
  } as unknown as IPlatformService;
  const fetches: unknown[] = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((...args: unknown[]) => { fetches.push(args); return Promise.reject(new Error("no network")); }) as typeof fetch;
  const productRow = (id: string) => container.querySelector<HTMLElement>(`[data-product="${id}"]`)!;
  const buttonIn = (element: Element, text: string) => [...element.querySelectorAll<HTMLButtonElement>("button")].find((entry) => entry.textContent === text)!;
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <InteractiveAnswerStateProvider scopeKey="owner">
            <AnswerFollowUpTargetContext.Provider value={{ prepare: async (request) => { requests.push(request); return "placed"; } }}>
              <HtmlWidgetScopeContext.Provider value={{ workspaceKey: "/p", taskId: "t", responseKey: "7", workspacePath: "/p" }}>
                <InteractiveAnswerBlock source={source} streaming={false} scopeKey="workspace:task:answer" />
              </HtmlWidgetScopeContext.Provider>
            </AnswerFollowUpTargetContext.Provider>
          </InteractiveAnswerStateProvider>
        </PlatformProvider>,
      ),
    );
    await settle();
    assert.equal(productRow("trail").dataset.productMeets, "all");
    assert.equal(productRow("ridge").dataset.productMeets, "fail");
    assert.equal(productRow("summit").dataset.productMeets, "unknown");
    assert.equal(productRow("trail").querySelector('[data-offer="c"]')!.getAttribute("data-offer-stale"), "true");
    assert.match(productRow("trail").querySelector("[data-product-variant]")!.textContent!, /Exact variant: size: 10, color: Brown, fit: Regular and wide/u);
    assert.match(productRow("trail").textContent!, /https:\/\/shop-a\.example\/trail-10-brown/u);
    assert.equal(container.querySelectorAll("a[href]").length, 0, "links are text, never opened by the card");
    assert.match(productRow("trail").querySelector("[data-product-conflicts]")!.textContent!, /Prices differ: \$136\.50 to \$139\.00\. Stock differs between retailers\./u);

    const budget = container.querySelector<HTMLInputElement>('input[aria-label="Budget"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(budget, "130");
      budget.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    await act(async () => budget.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    assert.equal(productRow("trail").dataset.productMeets, "fail", "a lower budget re-checks the product");

    await act(async () => buttonIn(productRow("ridge"), "Not interested").click());
    assert.equal(container.querySelector('[data-product="ridge"]'), null);
    await act(async () => buttonIn(container, "Show not interested (1)").click());
    assert.equal(productRow("ridge").dataset.productRejected, "true");
    await act(async () => buttonIn(productRow("trail"), "Shortlist").click());
    assert.equal(productRow("trail").dataset.productShortlisted, "true");
    assert.equal([...container.querySelectorAll("button")].some((entry) => /\b(buy now|buy it|check ?out|purchase|add to cart|order now)\b/iu.test(entry.textContent ?? "")), false, "no purchase control");

    assert.equal(requests.length, 0);
    await act(async () => buttonIn(productRow("summit"), "More like this").click());
    await settle();
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.componentId, "boots");
    assert.match(requests[0]!.text, /Find more products like Summit Lite/u);
    assert.match(requests[0]!.text, /Budget: at most \$130\.00/u);
    assert.match(requests[0]!.text, /Not interested in: Ridge GTX/u);
    assert.match(container.querySelector("[data-products-status]")!.textContent!, /Draft ready in the message box/u);

    assert.equal(saved.length, 0, "nothing is saved before the click");
    await act(async () => buttonIn(container, "Save buying guide…").click());
    await settle();
    assert.equal(saved.length, 1);
    assert.equal(saved[0]!.name, "Waterproof hiking boots.md");
    assert.match(saved[0]!.text, /## Shortlist\n\n### Synthetic Co Trailmaster Mid/u);
    assert.match(container.querySelector("[data-products-status]")!.textContent!, /Buying guide saved to \/tmp\/Waterproof hiking boots\.md\./u);
    assert.deepEqual(fetches, []);
    assert.equal(container.querySelector("form"), null);
  } finally {
    Date.now = originalNow;
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
  }
});
