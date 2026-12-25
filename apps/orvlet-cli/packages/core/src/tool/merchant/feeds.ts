// ============================================================
// Merchant feed readers for merchant_feeds (specs/merchant-feed-cart.md, parity row 1517).
// Pure: decoded file text in, products and promotions with their source rows out. Formats:
// Google Merchant Center attributes as CSV/TSV, RSS/Atom (g: namespace) or JSON, and schema.org
// Product JSON-LD in saved product pages. Rows that cannot be read are skipped with a reason.
// ============================================================

import type { MerchantAvailability, MerchantSourceRef } from "@orvlet/contracts";
import { detectDelimiter, parseDelimited } from "../tabular/delimited.js";
import { parseMoney, parseRange, type Money } from "./money.js";
import { MerchantFeedError } from "./errors.js";
import { elementText, findDirectChildText, findElementsByTagNames, parseXmlDocument } from "./markup-parser.js";
import { readProductPage } from "./product-page.js";

export { MerchantFeedError } from "./errors.js";

export interface ShippingRule {
  country?: string;
  region?: string;
  service?: string;
  price: Money;
  transit?: [number, number];
}

export interface FeedProduct {
  merchant: string;
  id: string;
  title: string;
  description?: string;
  brand?: string;
  gtin?: string;
  mpn?: string;
  condition?: string;
  productType?: string;
  link?: string;
  checkoutTemplate?: string;
  price: Money;
  salePrice?: Money;
  saleFrom?: number;
  saleTo?: number;
  saleFromText?: string;
  saleToText?: string;
  availability: MerchantAvailability;
  shipping: ShippingRule[];
  freeShipping: Array<{ country?: string; price: Money }>;
  handling?: [number, number];
  variant: Record<string, string>;
  priceValidUntil?: number;
  priceValidUntilText?: string;
  source: MerchantSourceRef;
  feedModifiedMs: number | null;
}

export interface FeedPromotion {
  merchant: string;
  id: string;
  title: string;
  code: string | null;
  kind: "percent_off" | "money_off" | "free_shipping";
  percentOff?: number;
  moneyOff?: Money;
  minimum?: Money;
  from?: number;
  to?: number;
  toText?: string;
  allProducts: boolean;
  itemIds: string[];
  brand?: string;
  source: MerchantSourceRef;
}

export interface ParsedFeed {
  kind: "products" | "promotions";
  format: "delimited" | "xml" | "json" | "html";
  merchant: string;
  products: FeedProduct[];
  promotions: FeedPromotion[];
  skipped: Array<{ source: MerchantSourceRef; reason: string }>;
}


type Attributes = Record<string, unknown>;

const VARIANT_KEYS = ["color", "size", "material", "pattern", "size_type", "size_system", "age_group", "gender"] as const;

function key(name: string): string {
  return name.trim().toLowerCase().replace(/^g:/u, "").replace(/[\s-]+/gu, "_");
}

function str(value: unknown): string | undefined {
  if (typeof value === "number") return String(value);
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function normalizeAvailability(raw: unknown): MerchantAvailability {
  const text = (str(raw) ?? "").toLowerCase().replace(/^https?:\/\/schema\.org\//u, "").replace(/[\s_-]+/gu, "");
  if (!text) return "unknown";
  if (["instock", "limitedavailability", "onlineonly", "instoreonly"].includes(text)) return "in_stock";
  if (["outofstock", "soldout", "discontinued"].includes(text)) return "out_of_stock";
  if (text === "preorder" || text === "presale") return "preorder";
  if (text === "backorder") return "backorder";
  return "unknown";
}

/** "US:CA:Express:15.99 USD:1:2:3:5" or a structured entry. */
function parseShipping(raw: unknown, problems: string[]): ShippingRule[] {
  const entries = Array.isArray(raw) ? raw : raw === undefined ? [] : [raw];
  const rules: ShippingRule[] = [];
  for (const entry of entries) {
    if (entry && typeof entry === "object") {
      const record = entry as Attributes;
      const price = parseMoney(record.price ?? record.cost);
      if ("error" in price) {
        problems.push(`shipping: ${price.error}`);
        continue;
      }
      const minTransit = Number(record.min_transit_time ?? record.minTransitTime);
      const maxTransit = Number(record.max_transit_time ?? record.maxTransitTime);
      rules.push({
        ...(str(record.country) ? { country: str(record.country)!.toUpperCase() } : {}),
        ...(str(record.region) ? { region: str(record.region) } : {}),
        ...(str(record.service) ? { service: str(record.service) } : {}),
        price,
        ...(Number.isFinite(minTransit) && Number.isFinite(maxTransit) && maxTransit >= minTransit ? { transit: [minTransit, maxTransit] as [number, number] } : {}),
      });
      continue;
    }
    for (const part of String(entry ?? "").split(/,(?=\s*[A-Za-z]{0,2}:)/u)) {
      const text = part.trim();
      if (!text) continue;
      const fields = text.split(":");
      if (fields.length < 4) {
        problems.push(`shipping "${text}" is not country:region:service:price`);
        continue;
      }
      const price = parseMoney(fields[3]);
      if ("error" in price) {
        problems.push(`shipping: ${price.error}`);
        continue;
      }
      const transit = fields.length >= 8 ? [Number(fields[6]), Number(fields[7])] : undefined;
      rules.push({
        ...(fields[0]!.trim() ? { country: fields[0]!.trim().toUpperCase() } : {}),
        ...(fields[1]!.trim() ? { region: fields[1]!.trim() } : {}),
        ...(fields[2]!.trim() ? { service: fields[2]!.trim() } : {}),
        price,
        ...(transit && transit.every(Number.isFinite) && transit[1]! >= transit[0]! ? { transit: transit as [number, number] } : {}),
      });
    }
  }
  return rules;
}

function parseFreeShipping(raw: unknown): Array<{ country?: string; price: Money }> {
  const out: Array<{ country?: string; price: Money }> = [];
  for (const entry of Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]) {
    if (entry && typeof entry === "object") {
      const record = entry as Attributes;
      const price = parseMoney(record.price_threshold ?? record.price);
      if (!("error" in price)) out.push({ ...(str(record.country) ? { country: str(record.country)!.toUpperCase() } : {}), price });
      continue;
    }
    for (const part of String(entry ?? "").split(",")) {
      const [country, price] = part.includes(":") ? [part.slice(0, part.indexOf(":")), part.slice(part.indexOf(":") + 1)] : ["", part];
      const money = parseMoney(price);
      if (!("error" in money)) out.push({ ...(country!.trim() ? { country: country!.trim().toUpperCase() } : {}), price: money });
    }
  }
  return out;
}

/** One product from Merchant Center attributes, or the reason it is skipped. */
export function productFromAttributes(
  attributes: Attributes,
  context: { merchant: string; source: MerchantSourceRef; feedModifiedMs: number | null },
): FeedProduct | { error: string } {
  const a: Attributes = {};
  for (const [name, value] of Object.entries(attributes)) a[key(name)] = value;
  const id = str(a.id ?? a.offerid ?? a.offer_id ?? a.sku);
  if (!id) return { error: "no id" };
  const title = str(a.title ?? a.name);
  if (!title) return { error: `product ${id} has no title` };
  const price = parseMoney(a.price);
  if ("error" in price) return { error: `product ${id}: ${price.error}` };
  const problems: string[] = [];
  let salePrice: Money | undefined;
  if (a.sale_price !== undefined && str(a.sale_price) !== undefined) {
    const sale = parseMoney(a.sale_price, price.currency);
    if ("error" in sale) problems.push(`sale_price: ${sale.error}`);
    else if (sale.currency !== price.currency) problems.push("sale_price is in another currency than price; ignored");
    else salePrice = sale;
  }
  const range = parseRange(str(a.sale_price_effective_date));
  if ("error" in range) return { error: `product ${id}: sale_price_effective_date: ${range.error}` };
  const handlingMin = Number(a.min_handling_time);
  const handlingMax = Number(a.max_handling_time);
  const variant: Record<string, string> = {};
  for (const name of VARIANT_KEYS) {
    const value = str(a[name]);
    if (value) variant[name] = value;
  }
  const validUntil = str(a.price_valid_until);
  const validMs = validUntil ? Date.parse(validUntil.length === 10 ? `${validUntil}T23:59:59Z` : validUntil) : NaN;
  const product: FeedProduct = {
    merchant: context.merchant,
    id,
    title,
    ...(str(a.description) ? { description: str(a.description) } : {}),
    ...(str(a.brand) ? { brand: str(a.brand) } : {}),
    ...(str(a.gtin ?? a.gtin13 ?? a.gtin12 ?? a.ean ?? a.upc) ? { gtin: str(a.gtin ?? a.gtin13 ?? a.gtin12 ?? a.ean ?? a.upc)!.replace(/\D/gu, "") } : {}),
    ...(str(a.mpn) ? { mpn: str(a.mpn) } : {}),
    ...(str(a.condition) ? { condition: str(a.condition)!.toLowerCase() } : {}),
    ...(str(a.product_type) ? { productType: str(a.product_type) } : {}),
    ...(str(a.link ?? a.url) ? { link: str(a.link ?? a.url) } : {}),
    ...(str(a.checkout_link_template) ? { checkoutTemplate: str(a.checkout_link_template) } : {}),
    price,
    ...(salePrice ? { salePrice } : {}),
    ...(range.from !== undefined ? { saleFrom: range.from, saleFromText: range.fromText } : {}),
    ...(range.to !== undefined ? { saleTo: range.to, saleToText: range.toText } : {}),
    availability: normalizeAvailability(a.availability),
    shipping: parseShipping(a.shipping, problems),
    freeShipping: parseFreeShipping(a.free_shipping_threshold),
    ...(Number.isFinite(handlingMin) && Number.isFinite(handlingMax) && handlingMax >= handlingMin && a.max_handling_time !== undefined
      ? { handling: [handlingMin, handlingMax] as [number, number] }
      : {}),
    variant,
    ...(Number.isFinite(validMs) ? { priceValidUntil: validMs, priceValidUntilText: validUntil } : {}),
    source: context.source,
    feedModifiedMs: context.feedModifiedMs,
  };
  return product;
}

export function promotionFromAttributes(attributes: Attributes, context: { merchant: string; source: MerchantSourceRef }): FeedPromotion | { error: string } {
  const a: Attributes = {};
  for (const [name, value] of Object.entries(attributes)) a[key(name)] = value;
  const id = str(a.promotion_id);
  if (!id) return { error: "no promotion_id" };
  const title = str(a.long_title ?? a.title) ?? id;
  const range = parseRange(str(a.promotion_effective_dates));
  if ("error" in range) return { error: `promotion ${id}: ${range.error}` };
  const percent = str(a.percent_off) ? Number(str(a.percent_off)!.replace("%", "")) : undefined;
  const moneyOff = str(a.money_off_amount) ? parseMoney(a.money_off_amount) : undefined;
  const minimum = str(a.minimum_purchase_amount) ? parseMoney(a.minimum_purchase_amount) : undefined;
  if (moneyOff && "error" in moneyOff) return { error: `promotion ${id}: money_off_amount: ${moneyOff.error}` };
  if (minimum && "error" in minimum) return { error: `promotion ${id}: minimum_purchase_amount: ${minimum.error}` };
  const freeShipping = /free_shipping/u.test(str(a.coupon_value_type) ?? "");
  let kind: FeedPromotion["kind"];
  if (freeShipping) kind = "free_shipping";
  else if (percent !== undefined && Number.isFinite(percent) && percent > 0 && percent <= 100) kind = "percent_off";
  else if (moneyOff && !("error" in moneyOff) && moneyOff.minor > 0) kind = "money_off";
  else return { error: `promotion ${id} has no percent_off, money_off_amount or free shipping` };
  const offerType = (str(a.offer_type) ?? "no_code").toLowerCase();
  const code = offerType === "generic_code" ? (str(a.generic_redemption_code) ?? null) : null;
  if (offerType === "generic_code" && !code) return { error: `promotion ${id} needs a code but has no generic_redemption_code` };
  const itemIds = Array.isArray(a.item_id)
    ? (a.item_id as unknown[]).map((value) => String(value).trim()).filter(Boolean)
    : (str(a.item_id) ?? "").split(/[\s,]+/u).filter(Boolean);
  const applicability = (str(a.product_applicability) ?? (itemIds.length > 0 ? "specific_products" : "all_products")).toLowerCase();
  return {
    merchant: context.merchant,
    id,
    title,
    code,
    kind,
    ...(kind === "percent_off" ? { percentOff: percent! } : {}),
    ...(kind === "money_off" ? { moneyOff: moneyOff as Money } : {}),
    ...(minimum ? { minimum: minimum as Money } : {}),
    ...(range.from !== undefined ? { from: range.from } : {}),
    ...(range.to !== undefined ? { to: range.to, toText: range.toText } : {}),
    allProducts: applicability === "all_products",
    itemIds,
    ...(str(a.brand) ? { brand: str(a.brand) } : {}),
    source: context.source,
  };
}

function isPromotionAttributes(attributes: Attributes): boolean {
  return Object.keys(attributes).some((name) => key(name) === "promotion_id");
}

function collect(
  entries: Array<{ attributes: Attributes; source: MerchantSourceRef }>,
  merchant: string,
  format: ParsedFeed["format"],
  feedModifiedMs: number | null,
): ParsedFeed {
  const kind = entries.some((entry) => isPromotionAttributes(entry.attributes)) ? "promotions" : "products";
  const feed: ParsedFeed = { kind, format, merchant, products: [], promotions: [], skipped: [] };
  for (const entry of entries) {
    if (kind === "promotions") {
      const promotion = promotionFromAttributes(entry.attributes, { merchant, source: entry.source });
      if ("error" in promotion) feed.skipped.push({ source: entry.source, reason: promotion.error });
      else feed.promotions.push(promotion);
    } else {
      const product = productFromAttributes(entry.attributes, { merchant, source: entry.source, feedModifiedMs });
      if ("error" in product) feed.skipped.push({ source: entry.source, reason: product.error });
      else feed.products.push(product);
    }
  }
  return feed;
}

function parseDelimitedFeed(file: string, text: string, merchant: string, modified: number | null): ParsedFeed {
  const rows = parseDelimited(text, detectDelimiter(text));
  if (rows.length === 0) throw new MerchantFeedError(`${file} is empty.`);
  const header = rows[0]!.cells.map(key);
  if (!header.includes("id") && !header.includes("promotion_id") && !header.includes("offer_id")) {
    throw new MerchantFeedError(`${file}: the header names no id or promotion_id column (found: ${rows[0]!.cells.join(", ")}).`);
  }
  const entries = rows.slice(1).map((row) => {
    const attributes: Attributes = {};
    header.forEach((name, index) => {
      const value = row.cells[index];
      if (value === undefined || value.trim() === "") return;
      if (name === "item_id" && attributes.item_id !== undefined) attributes.item_id = `${String(attributes.item_id)},${value}`;
      else if (name === "shipping" && attributes.shipping !== undefined) attributes.shipping = `${String(attributes.shipping)},${value}`;
      else attributes[name] = value;
    });
    return { attributes, source: { file, line: row.line } };
  });
  return collect(entries, merchant, "delimited", modified);
}

function parseXmlFeed(file: string, text: string, merchantOverride: string | undefined, fallback: string, modified: number | null): ParsedFeed {
  const doc = parseXmlDocument(text);
  const channelTitle = findDirectChildText(doc, "channel", "title") || findDirectChildText(doc, "feed", "title");
  const merchant = merchantOverride ?? (channelTitle || fallback);
  const items = findElementsByTagNames(doc, new Set(["item", "entry"]));
  if (items.length === 0) throw new MerchantFeedError(`${file} has no <item> or <entry> elements.`);
  const entries = items.map((element, index) => {
    const attributes: Attributes = {};
    const shipping: Attributes[] = [];
    for (const child of element.children) {
      const name = key(child.name);
      if (name === "shipping" || name === "free_shipping_threshold") {
        const group: Attributes = {};
        for (const part of child.children) group[key(part.name)] = elementText(part).trim();
        if (name === "shipping") shipping.push(group);
        else attributes.free_shipping_threshold = [...((attributes.free_shipping_threshold as Attributes[] | undefined) ?? []), group];
        continue;
      }
      const value = elementText(child).trim();
      if (!value && name === "link") {
        const href = child.attributes.href;
        if (href) attributes.link = href;
        continue;
      }
      if (!value) continue;
      if (name === "item_id" && attributes.item_id !== undefined) attributes.item_id = [...(Array.isArray(attributes.item_id) ? attributes.item_id : [attributes.item_id]), value];
      else if (attributes[name] === undefined) attributes[name] = value;
    }
    if (shipping.length > 0) attributes.shipping = shipping;
    return { attributes, source: { file, item: index + 1 } };
  });
  return collect(entries, merchant, "xml", modified);
}

function parseJsonFeed(file: string, text: string, merchantOverride: string | undefined, fallback: string, modified: number | null): ParsedFeed {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new MerchantFeedError(`${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const record = data && typeof data === "object" && !Array.isArray(data) ? (data as Attributes) : undefined;
  const list = Array.isArray(data)
    ? data
    : Array.isArray(record?.products)
      ? record!.products
      : Array.isArray(record?.items)
        ? record!.items
        : Array.isArray(record?.promotions)
          ? record!.promotions
          : undefined;
  if (!list) throw new MerchantFeedError(`${file}: expected an array of products (or { products: [...] }).`);
  const name = merchantOverride ?? (typeof record?.merchant === "string" && record.merchant.trim() ? record.merchant.trim() : fallback);
  const entries = (list as unknown[]).map((entry, index) => ({
    attributes: entry && typeof entry === "object" && !Array.isArray(entry) ? (entry as Attributes) : {},
    source: { file, item: index + 1 },
  }));
  return collect(entries, name, "json", modified);
}

/** Parses one feed file by its extension. */
export function parseMerchantFeed(input: { file: string; text: string; merchant?: string; modifiedMs: number | null }): ParsedFeed {
  const lower = input.file.toLowerCase();
  const base = input.file.split(/[\\/]/u).pop()!.replace(/\.[^.]+$/u, "");
  if (lower.endsWith(".json")) return parseJsonFeed(input.file, input.text, input.merchant, base, input.modifiedMs);
  if (lower.endsWith(".xml") || lower.endsWith(".rss") || lower.endsWith(".atom")) return parseXmlFeed(input.file, input.text, input.merchant, base, input.modifiedMs);
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    const page = readProductPage(input.file, input.text, input.merchant, base);
    return collect(page.entries, page.merchant, "html", input.modifiedMs);
  }
  return parseDelimitedFeed(input.file, input.text, input.merchant ?? base, input.modifiedMs);
}
