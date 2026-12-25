// ============================================================
// Comparison and cart drafts for merchant_feeds (specs/merchant-feed-cart.md, parity row 1517).
// Pure: parsed feeds, the evaluation time and the destination in; offers grouped into products
// and per-merchant cart drafts out. Currencies are never converted; nothing is bought.
// ============================================================

import type { MerchantCart, MerchantFeedsInput, MerchantOffer, MerchantProduct, MerchantPromotionView } from "@orvlet/contracts";
import type { FeedProduct, FeedPromotion } from "./feeds.js";
import { formatMoney, toView, type Money } from "./money.js";

export const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
export const CART_NOTICE =
  "This is a draft. Orvlet has not placed an order, reserved stock, signed in or paid. Review it, then open the merchant's links yourself to buy; the merchant's checkout shows the final price, shipping and taxes.";
export const COMPARE_NOTICE =
  "Prices, stock and promotions are as stated in the feed files at their modification times; Orvlet fetched nothing and bought nothing.";

export function offerRef(product: FeedProduct): string {
  return `${product.merchant}:${product.id}`;
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

/** The price at `asOf` and how the sale was treated. */
export function priceAt(product: FeedProduct, asOf: number): { price: Money; sale: MerchantOffer["sale"] } {
  if (!product.salePrice) return { price: product.price, sale: null };
  const from = product.saleFromText ?? null;
  const to = product.saleToText ?? null;
  const view = { price: toView(product.salePrice), from, to };
  if (product.salePrice.minor >= product.price.minor) {
    return { price: product.price, sale: { ...view, applied: false, note: "the sale price is not lower than the price; not applied" } };
  }
  if (product.saleFrom !== undefined && asOf < product.saleFrom) {
    return { price: product.price, sale: { ...view, applied: false, note: `the sale starts ${from}; not applied yet` } };
  }
  if (product.saleTo !== undefined && asOf > product.saleTo) {
    return { price: product.price, sale: { ...view, applied: false, note: `the sale ended ${to}; not applied` } };
  }
  return { price: product.salePrice, sale: { ...view, applied: true, note: from || to ? `sale price from ${from ?? "now"} to ${to ?? "further notice"}` : "sale price" } };
}

export function shippingFor(product: FeedProduct, shipTo: string): { cost: Money; service: string | null; transit?: [number, number] } | null {
  const matching = product.shipping.filter((rule) => rule.price.currency === product.price.currency && (!rule.country || rule.country === shipTo));
  if (matching.length === 0) return null;
  const cheapest = [...matching].sort((a, b) => a.price.minor - b.price.minor)[0]!;
  return { cost: cheapest.price, service: cheapest.service ?? null, ...(cheapest.transit ? { transit: cheapest.transit } : {}) };
}

function freeShippingThreshold(product: FeedProduct, shipTo: string): Money | null {
  const match = product.freeShipping.find((entry) => entry.price.currency === product.price.currency && (!entry.country || entry.country === shipTo));
  return match?.price ?? null;
}

export function deliveryEstimate(product: FeedProduct, shipTo: string): string | null {
  const shipping = shippingFor(product, shipTo);
  const handling = product.handling;
  const transit = shipping?.transit;
  if (!handling && !transit) return null;
  if (handling && transit) return `${handling[0] + transit[0]}–${handling[1] + transit[1]} business days (handling ${handling[0]}–${handling[1]}, transit ${transit[0]}–${transit[1]})`;
  if (handling) return `ships in ${handling[0]}–${handling[1]} business days; transit time not stated`;
  return `transit ${transit![0]}–${transit![1]} business days; handling time not stated`;
}

export function staleReason(product: FeedProduct, asOf: number): string | null {
  if (product.priceValidUntil !== undefined && product.priceValidUntil < asOf) return `the page says the price was valid until ${product.priceValidUntilText}`;
  if (product.feedModifiedMs !== null && asOf - product.feedModifiedMs > STALE_AFTER_MS) {
    const days = Math.floor((asOf - product.feedModifiedMs) / STALE_AFTER_MS);
    return `the feed file is ${days} day${days === 1 ? "" : "s"} old; the merchant's current price and stock may differ`;
  }
  if (product.feedModifiedMs === null) return "the feed file's modification time is unknown";
  return null;
}

export function promotionView(promotion: FeedPromotion): MerchantPromotionView {
  return {
    id: promotion.id,
    title: promotion.title,
    code: promotion.code,
    kind: promotion.kind,
    percentOff: promotion.percentOff ?? null,
    moneyOff: promotion.moneyOff ? toView(promotion.moneyOff) : null,
    minimumPurchase: promotion.minimum ? toView(promotion.minimum) : null,
    validUntil: promotion.toText ?? null,
    source: promotion.source,
  };
}

export function promotionApplies(promotion: FeedPromotion, product: FeedProduct, asOf: number): boolean {
  if (promotion.merchant !== product.merchant) return false;
  if (promotion.from !== undefined && asOf < promotion.from) return false;
  if (promotion.to !== undefined && asOf > promotion.to) return false;
  if (promotion.brand && promotion.brand.toLowerCase() !== (product.brand ?? "").toLowerCase()) return false;
  if (promotion.moneyOff && promotion.moneyOff.currency !== product.price.currency) return false;
  return promotion.allProducts || promotion.itemIds.includes(product.id);
}

export function buildOffer(product: FeedProduct, promotions: readonly FeedPromotion[], asOf: number, shipTo: string): MerchantOffer {
  const { price, sale } = priceAt(product, asOf);
  const shipping = shippingFor(product, shipTo);
  const free = freeShippingThreshold(product, shipTo);
  const checkoutLink = product.checkoutTemplate ? product.checkoutTemplate.replaceAll("{id}", encodeURIComponent(product.id)) : null;
  return {
    offer: offerRef(product),
    merchant: product.merchant,
    id: product.id,
    title: product.title,
    variant: product.variant,
    price: toView(price),
    regularPrice: toView(product.price),
    sale,
    availability: product.availability,
    shipping: shipping ? { cost: toView(shipping.cost), service: shipping.service, freeOver: free ? toView(free) : null } : null,
    delivery: deliveryEstimate(product, shipTo),
    landed: shipping ? toView({ minor: price.minor + (free && price.minor >= free.minor ? 0 : shipping.cost.minor), currency: price.currency }) : null,
    promotions: promotions.filter((promotion) => promotionApplies(promotion, product, asOf)).map(promotionView),
    link: product.link ?? null,
    checkoutLink,
    feedAsOf: product.feedModifiedMs === null ? null : iso(product.feedModifiedMs),
    stale: staleReason(product, asOf),
    source: product.source,
  };
}

function productKey(product: FeedProduct): string {
  if (product.gtin) return `gtin:${product.gtin.replace(/^0+/u, "")}`;
  if (product.brand && product.mpn) return `mpn:${product.brand.toLowerCase()}|${product.mpn.toLowerCase()}`;
  return `title:${product.title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()}`;
}

function matchesQuery(product: FeedProduct, query: string | undefined): boolean {
  if (!query?.trim()) return true;
  const haystack = [product.title, product.brand, product.productType, product.description, ...Object.values(product.variant)].join(" ").toLowerCase();
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((word) => word.length > 0)
    .every((word) => haystack.includes(word));
}

export function compareProducts(
  products: readonly FeedProduct[],
  promotions: readonly FeedPromotion[],
  input: Pick<MerchantFeedsInput, "query" | "max_price" | "currency" | "brand" | "condition" | "in_stock_only" | "limit">,
  asOf: number,
  shipTo: string,
): MerchantProduct[] {
  const groups = new Map<string, FeedProduct[]>();
  for (const product of products) {
    if (!matchesQuery(product, input.query)) continue;
    if (input.brand && (product.brand ?? "").toLowerCase() !== input.brand.toLowerCase()) continue;
    if (input.condition && (product.condition ?? "new") !== input.condition) continue;
    if (input.in_stock_only && product.availability !== "in_stock") continue;
    const key = productKey(product);
    const list = groups.get(key) ?? [];
    list.push(product);
    groups.set(key, list);
  }
  const result: MerchantProduct[] = [];
  for (const [key, list] of groups) {
    let offers = list.map((product) => buildOffer(product, promotions, asOf, shipTo));
    if (input.max_price !== undefined && input.currency) {
      const currency = input.currency.toUpperCase();
      offers = offers.filter((offer) => offer.price.currency === currency && (offer.landed ?? offer.price).amount <= input.max_price!);
    }
    if (offers.length === 0) continue;
    offers.sort((a, b) => a.price.currency.localeCompare(b.price.currency) || (a.landed ?? a.price).amount - (b.landed ?? b.price).amount);
    const differences: string[] = [];
    const byCurrency = new Map<string, number[]>();
    for (const offer of offers) byCurrency.set(offer.price.currency, [...(byCurrency.get(offer.price.currency) ?? []), offer.price.amount]);
    for (const [currency, amounts] of byCurrency) {
      const min = Math.min(...amounts);
      const max = Math.max(...amounts);
      if (min !== max) differences.push(`Prices differ: ${formatMoney({ amount: min, currency })} to ${formatMoney({ amount: max, currency })}.`);
    }
    if (byCurrency.size > 1) differences.push(`Offers are in ${[...byCurrency.keys()].join(" and ")}; they are not converted or compared.`);
    if (new Set(offers.map((offer) => offer.availability)).size > 1) differences.push("Availability differs between merchants.");
    if (new Set(offers.map((offer) => (offer.shipping ? `${offer.shipping.cost.amount}${offer.shipping.cost.currency}` : "none"))).size > 1) differences.push("Shipping differs between merchants.");
    const head = list[0]!;
    result.push({
      key,
      title: head.title,
      brand: head.brand ?? null,
      gtin: head.gtin ?? null,
      mpn: head.mpn ?? null,
      offers,
      differences,
    });
  }
  result.sort((a, b) => (a.offers[0]!.landed ?? a.offers[0]!.price).amount - (b.offers[0]!.landed ?? b.offers[0]!.price).amount || a.title.localeCompare(b.title));
  return result.slice(0, input.limit ?? 20);
}

interface CartLineInternal {
  product: FeedProduct;
  quantity: number;
  unit: Money;
}

function discountFor(promotion: FeedPromotion, lines: readonly CartLineInternal[], asOf: number): { minor: number; eligible: number } | null {
  const eligible = lines.filter((line) => promotionApplies(promotion, line.product, asOf));
  if (eligible.length === 0) return null;
  const eligibleSubtotal = eligible.reduce((total, line) => total + line.unit.minor * line.quantity, 0);
  if (promotion.minimum && (promotion.minimum.currency !== eligible[0]!.unit.currency || eligibleSubtotal < promotion.minimum.minor)) return null;
  if (promotion.kind === "percent_off") return { minor: Math.round((eligibleSubtotal * promotion.percentOff!) / 100), eligible: eligibleSubtotal };
  if (promotion.kind === "money_off") return { minor: Math.min(promotion.moneyOff!.minor, eligibleSubtotal), eligible: eligibleSubtotal };
  return { minor: 0, eligible: eligibleSubtotal };
}

export function buildCarts(
  products: readonly FeedProduct[],
  promotions: readonly FeedPromotion[],
  items: NonNullable<MerchantFeedsInput["items"]>,
  asOf: number,
  shipTo: string,
): { carts: MerchantCart[]; refused: Array<{ offer: string; reason: string }> } {
  const byRef = new Map(products.map((product) => [offerRef(product), product]));
  const refused: Array<{ offer: string; reason: string }> = [];
  const baskets = new Map<string, CartLineInternal[]>();
  for (const item of items) {
    const product = byRef.get(item.offer);
    if (!product) {
      refused.push({ offer: item.offer, reason: "no offer with this reference is in the feeds; use an offer reference from a compare result" });
      continue;
    }
    if (product.availability === "out_of_stock") {
      refused.push({ offer: item.offer, reason: "out of stock in the feed; not added and nothing substituted" });
      continue;
    }
    const { price } = priceAt(product, asOf);
    const key = `${product.merchant}\u0000${price.currency}`;
    const lines = baskets.get(key) ?? [];
    const existing = lines.find((line) => line.product === product);
    if (existing) existing.quantity = Math.min(99, existing.quantity + item.quantity);
    else lines.push({ product, quantity: item.quantity, unit: price });
    baskets.set(key, lines);
  }
  const carts: MerchantCart[] = [];
  for (const lines of baskets.values()) {
    const merchant = lines[0]!.product.merchant;
    const currency = lines[0]!.unit.currency;
    const warnings: string[] = [];
    const subtotal = lines.reduce((total, line) => total + line.unit.minor * line.quantity, 0);
    // Shipping estimate before any promotion.
    let shippingMinor = 0;
    let complete = true;
    let shippingNote: string;
    const perItem = lines.map((line) => ({ line, shipping: shippingFor(line.product, shipTo) }));
    const unknown = perItem.filter((entry) => !entry.shipping);
    const thresholds = lines.map((line) => freeShippingThreshold(line.product, shipTo)).filter((value): value is Money => value !== null);
    // Free by threshold only when every line has one for ship_to; the highest of them must be reached.
    const threshold = thresholds.length === lines.length && thresholds.length > 0 ? Math.max(...thresholds.map((value) => value.minor)) : null;
    const estimate = (afterDiscount: number) => {
      if (unknown.length > 0) {
        return {
          minor: Math.max(0, ...perItem.filter((entry) => entry.shipping).map((entry) => entry.shipping!.cost.minor)),
          complete: false,
          note: `Shipping to ${shipTo} is unknown for ${unknown.map((entry) => entry.line.product.title).join(", ")}; the total is incomplete.`,
        };
      }
      if (threshold !== null && afterDiscount >= threshold) {
        return { minor: 0, complete: true, note: `Free shipping: the subtotal after discounts reaches the feed's free-shipping threshold of ${formatMoney({ minor: threshold, currency })}.` };
      }
      const minor = Math.max(...perItem.map((entry) => entry.shipping!.cost.minor));
      const service = perItem.find((entry) => entry.shipping!.cost.minor === minor)?.shipping?.service;
      return {
        minor,
        complete: true,
        note: `Estimate from the feed: the highest per-item shipping cost to ${shipTo}${service ? ` (${service})` : ""}; the merchant's checkout decides the actual shipping.`,
      };
    };
    // At most one promotion: the one that saves most (a free-shipping promotion saves the shipping estimate).
    let best: { promotion: FeedPromotion; minor: number; saving: number } | null = null;
    for (const promotion of promotions) {
      const discount = discountFor(promotion, lines, asOf);
      if (!discount) continue;
      const saving = promotion.kind === "free_shipping" ? (unknown.length > 0 ? 0 : estimate(subtotal).minor) : discount.minor;
      if (saving <= 0) continue;
      if (!best || saving > best.saving) best = { promotion, minor: promotion.kind === "free_shipping" ? 0 : discount.minor, saving };
    }
    const afterDiscount = subtotal - (best?.minor ?? 0);
    if (best?.promotion.kind === "free_shipping") {
      shippingNote = `Free standard shipping with the promotion "${best.promotion.title}".`;
    } else {
      const shipping = estimate(afterDiscount);
      shippingMinor = shipping.minor;
      complete = shipping.complete;
      shippingNote = shipping.note;
    }
    const deliveries = lines.map((line) => deliveryEstimate(line.product, shipTo));
    const delivery = deliveries.every((value) => value === deliveries[0]) ? deliveries[0] ?? null : deliveries.filter(Boolean).join("; ") || null;
    const cartLines = lines.map((line) => {
      const stale = staleReason(line.product, asOf);
      if (stale) warnings.push(`${line.product.title}: ${stale}.`);
      if (line.product.availability === "preorder" || line.product.availability === "backorder") warnings.push(`${line.product.title} is on ${line.product.availability}; it may ship later than the estimate.`);
      if (line.product.availability === "unknown") warnings.push(`${line.product.title}: the feed states no availability.`);
      return {
        offer: offerRef(line.product),
        title: line.product.title,
        variant: line.product.variant,
        quantity: line.quantity,
        unitPrice: toView(line.unit),
        lineTotal: toView({ minor: line.unit.minor * line.quantity, currency }),
        availability: line.product.availability,
        stale,
        link: line.product.link ?? null,
        source: line.product.source,
      };
    });
    if (best) warnings.push(`Promotions are not combined; the merchant's checkout decides the final discount${best.promotion.code ? ` (enter the code ${best.promotion.code})` : ""}.`);
    const checkout = lines.flatMap((line): MerchantCart["checkout"] => {
      if (line.product.checkoutTemplate) return [{ offer: offerRef(line.product), url: line.product.checkoutTemplate.replaceAll("{id}", encodeURIComponent(line.product.id)), kind: "checkout" as const }];
      if (line.product.link) return [{ offer: offerRef(line.product), url: line.product.link, kind: "product" as const }];
      warnings.push(`${line.product.title} has no link in the feed; find it on the merchant's site.`);
      return [];
    });
    carts.push({
      merchant,
      currency,
      lines: cartLines,
      subtotal: toView({ minor: subtotal, currency }),
      promotion: best ? { promotion: promotionView(best.promotion), discount: toView({ minor: best.promotion.kind === "free_shipping" ? best.saving : best.minor, currency }) } : null,
      shipping: toView({ minor: shippingMinor, currency }),
      shippingNote,
      delivery,
      total: toView({ minor: afterDiscount + shippingMinor, currency }),
      complete,
      checkout,
      warnings,
    });
  }
  return { carts, refused };
}
