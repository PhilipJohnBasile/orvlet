// ============================================================
// Saved product pages for merchant_feeds (specs/merchant-feed-cart.md, parity row 1517): the
// schema.org Product data (JSON-LD) a public product page carries, as Merchant Center attributes.
// ============================================================

import type { MerchantSourceRef } from "@orvlet/contracts";
import { MerchantFeedError } from "./errors.js";
import { extractJsonLdScriptBlocks } from "./markup-parser.js";

type Attributes = Record<string, unknown>;

function typesOf(node: Attributes): string[] {
  const type = node["@type"];
  return (Array.isArray(type) ? type : [type]).map((value) => String(value ?? ""));
}

function productNodes(value: unknown, found: Attributes[] = []): Attributes[] {
  if (Array.isArray(value)) {
    for (const item of value) productNodes(item, found);
  } else if (value && typeof value === "object") {
    const node = value as Attributes;
    if (typesOf(node).includes("Product")) found.push(node);
    else if (node["@graph"]) productNodes(node["@graph"], found);
  }
  return found;
}

function first(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

/** Merchant Center attributes for one schema.org Offer of a Product. */
function attributesFromJsonLd(product: Attributes, offer: Attributes): Attributes {
  const brand = first(product.brand);
  const shippingDetails = Array.isArray(offer.shippingDetails) ? offer.shippingDetails : offer.shippingDetails ? [offer.shippingDetails] : [];
  const shipping: Attributes[] = [];
  let handling: [number, number] | undefined;
  for (const raw of shippingDetails as Attributes[]) {
    const rate = (raw.shippingRate ?? {}) as Attributes;
    const destination = first(raw.shippingDestination) as Attributes | undefined;
    const delivery = (raw.deliveryTime ?? {}) as Attributes;
    const transit = (delivery.transitTime ?? {}) as Attributes;
    const handlingTime = (delivery.handlingTime ?? {}) as Attributes;
    if (handlingTime.minValue !== undefined && handlingTime.maxValue !== undefined) handling = [Number(handlingTime.minValue), Number(handlingTime.maxValue)];
    shipping.push({
      country: destination?.addressCountry,
      price: { value: rate.value, currency: rate.currency },
      ...(transit.minValue !== undefined ? { min_transit_time: transit.minValue, max_transit_time: transit.maxValue } : {}),
    });
  }
  const offered = (product.offers ?? {}) as Attributes;
  return {
    id: offer.sku ?? product.sku ?? product.productID ?? product.mpn ?? product.gtin13 ?? product.gtin,
    title: product.name,
    description: product.description,
    brand: brand && typeof brand === "object" ? (brand as Attributes).name : brand,
    gtin: product.gtin13 ?? product.gtin12 ?? product.gtin14 ?? product.gtin8 ?? product.gtin,
    mpn: product.mpn,
    color: product.color,
    size: product.size,
    condition: typeof offer.itemCondition === "string" ? offer.itemCondition.replace(/^https?:\/\/schema\.org\//u, "").replace(/Condition$/u, "") : undefined,
    link: offer.url ?? product.url,
    price: { value: offer.price ?? offer.lowPrice ?? offered.lowPrice, currency: offer.priceCurrency ?? offered.priceCurrency },
    availability: offer.availability,
    price_valid_until: offer.priceValidUntil,
    ...(shipping.length > 0 ? { shipping } : {}),
    ...(handling ? { min_handling_time: handling[0], max_handling_time: handling[1] } : {}),
  };
}

/** The page's offers as Merchant Center attributes, and the merchant it names. */
export function readProductPage(file: string, text: string, merchantOverride: string | undefined, fallback: string): { merchant: string; entries: Array<{ attributes: Attributes; source: MerchantSourceRef }> } {
  const blocks = extractJsonLdScriptBlocks(text);
  const entries: Array<{ attributes: Attributes; source: MerchantSourceRef }> = [];
  let seller: string | undefined;
  blocks.forEach((rawJson, index) => {
    let data: unknown;
    try {
      data = JSON.parse(rawJson);
    } catch {
      return;
    }
    for (const product of productNodes(data)) {
      const offers = product.offers;
      const list = (Array.isArray(offers) ? offers : offers ? [offers] : []) as Attributes[];
      const expanded = list.flatMap((offer) => (typesOf(offer).includes("AggregateOffer") && Array.isArray(offer.offers) ? (offer.offers as Attributes[]) : [offer]));
      for (const offer of expanded) {
        const sellerName = (offer.seller as Attributes | undefined)?.name;
        if (!seller && typeof sellerName === "string") seller = sellerName;
        entries.push({ attributes: attributesFromJsonLd(product, offer), source: { file, item: index + 1 } });
      }
    }
  });
  if (entries.length === 0) throw new MerchantFeedError(`${file}: no schema.org Product data with an offer was found in the page.`);
  const pageHost = (() => {
    const url = entries[0]?.attributes.link;
    try {
      return typeof url === "string" ? new URL(url).hostname : undefined;
    } catch {
      return undefined;
    }
  })();
  return { merchant: merchantOverride ?? seller ?? pageHost ?? fallback, entries };
}

