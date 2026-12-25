import { z } from "zod";
import { answerComponentBase as base, answerId as id, answerLabel as label } from "./interactiveAnswerPrimitives.js";

// Shopping research cards (specs/shopping-research.md). Products with exact variants and sourced,
// timestamped offers; constraints the user can change; feedback and a buying guide. Everything is
// checked locally from the record: no offer is refreshed, nothing is bought, nothing goes to a merchant.

export const PRODUCTS_MAX = 24;
export const PRODUCT_OFFERS_MAX = 8;
/** Offers checked longer ago than this are marked stale (prices and stock move). */
export const OFFER_STALE_MS = 24 * 60 * 60 * 1000;

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const isoTime = z.string().refine((value) => /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/u.test(value) && !Number.isNaN(Date.parse(value)), "Use an ISO 8601 time with a zone.");
const currency = z.string().regex(/^[A-Z]{3}$/u);
const short = z.string().max(120);
const relativeImage = z
  .string()
  .max(500)
  .refine(
    (value) =>
      !value.startsWith("/") && !value.includes("\\") && !value.includes("://") && value.split("/").every((segment) => segment !== "" && segment !== "." && segment !== ".."),
    "An image is a relative path to a file in the project; links are not loaded.",
  )
  .refine((value) => /\.(png|jpe?g|webp|gif)$/iu.test(value), "An image is a PNG, JPEG, WebP or GIF file.");

const constraintSchema = z.discriminatedUnion("kind", [
  z.strictObject({ id, label, kind: z.literal("max-price"), value: z.number().finite().positive(), currency }),
  z.strictObject({ id, label, kind: z.literal("equals"), field: id, value: short.pipe(z.string().min(1)) }),
  z.strictObject({ id, label, kind: z.literal("includes"), field: id, value: short.pipe(z.string().min(1)) }),
  z.strictObject({ id, label, kind: z.literal("dates"), from: isoDate, to: isoDate }),
]);
export type ProductConstraint = z.infer<typeof constraintSchema>;

const offerSchema = z.strictObject({
  id,
  retailer: label,
  price: z.number().finite().min(0),
  /** The price with shipping, taxes or fees when the source states it. */
  total: z.number().finite().min(0).optional(),
  currency,
  stock: z.enum(["in-stock", "low", "out-of-stock", "unknown"]),
  checkedAt: isoTime,
  /** Shown as text only; never opened or fetched by the card. */
  url: z.string().max(500).optional(),
  /** For stays and bookings: the dates this offer is for. */
  dates: z.strictObject({ from: isoDate, to: isoDate }).optional(),
});
export type ProductOffer = z.infer<typeof offerSchema>;

const productSchema = z.strictObject({
  id,
  name: label,
  brand: label.optional(),
  /** The exact variant, such as size and color. */
  variant: z.record(id, short).refine((value) => Object.keys(value).length <= 8, "At most 8 variant fields."),
  specs: z.record(id, short).refine((value) => Object.keys(value).length <= 16, "At most 16 specs.").optional(),
  image: z.strictObject({ path: relativeImage, alt: label }).optional(),
  offers: z.array(offerSchema).max(PRODUCT_OFFERS_MAX),
  /** Facts the research could not find. */
  missing: z.array(short).max(8).optional(),
});
export type Product = z.infer<typeof productSchema>;

export const productsComponentSchema = z
  .strictObject({
    ...base,
    type: z.literal("products"),
    /** When the offers were researched. */
    queryAt: isoTime,
    constraints: z.array(constraintSchema).max(8).optional(),
    /** A visual reference the user gave (a project image), described for the research. */
    reference: z.strictObject({ path: relativeImage, alt: label }).optional(),
    products: z.array(productSchema).min(1).max(PRODUCTS_MAX),
  })
  .superRefine((value, context) => {
    const constraints = new Set<string>();
    for (const [index, constraint] of (value.constraints ?? []).entries()) {
      if (constraints.has(constraint.id)) context.addIssue({ code: "custom", path: ["constraints", index, "id"], message: "Duplicate constraint ID." });
      constraints.add(constraint.id);
      if (constraint.kind === "dates" && constraint.to < constraint.from)
        context.addIssue({ code: "custom", path: ["constraints", index, "to"], message: "The end date is before the start date." });
    }
    const products = new Set<string>();
    for (const [index, product] of value.products.entries()) {
      if (products.has(product.id)) context.addIssue({ code: "custom", path: ["products", index, "id"], message: "Duplicate product ID." });
      products.add(product.id);
      const offers = new Set<string>();
      for (const [offerIndex, offer] of product.offers.entries()) {
        if (offers.has(offer.id)) context.addIssue({ code: "custom", path: ["products", index, "offers", offerIndex, "id"], message: "Duplicate offer ID." });
        offers.add(offer.id);
      }
    }
  });

export type ProductsComponent = z.infer<typeof productsComponentSchema>;

export interface ProductsState {
  /** User changes to constraint values, by constraint id. */
  constraints?: Record<string, { value?: string | number; from?: string; to?: string }>;
  rejected?: string[];
  shortlisted?: string[];
  showRejected?: boolean;
}

export type ConstraintResult = "pass" | "fail" | "unknown";

export function effectiveConstraints(component: ProductsComponent, state: ProductsState | undefined): ProductConstraint[] {
  return (component.constraints ?? []).map((constraint) => {
    const change = state?.constraints?.[constraint.id];
    if (!change) return constraint;
    if (constraint.kind === "max-price") {
      const value = typeof change.value === "number" ? change.value : Number(change.value);
      return Number.isFinite(value) && value > 0 ? { ...constraint, value } : constraint;
    }
    if (constraint.kind === "dates") {
      const from = typeof change.from === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(change.from) ? change.from : constraint.from;
      const to = typeof change.to === "string" && /^\d{4}-\d{2}-\d{2}$/u.test(change.to) ? change.to : constraint.to;
      return to >= from ? { ...constraint, from, to } : constraint;
    }
    const value = typeof change.value === "string" ? change.value.trim().slice(0, 120) : "";
    return value ? { ...constraint, value } : constraint;
  });
}

export interface OfferStatus {
  offer: ProductOffer;
  /** Why the offer cannot be relied on now; empty when current. */
  stale: string[];
}

/** Each offer with the reasons it is stale: an old check, or dates other than the requested ones. */
export function offerStatuses(product: Product, constraints: readonly ProductConstraint[], now: number): OfferStatus[] {
  const dates = constraints.find((constraint) => constraint.kind === "dates");
  return product.offers.map((offer) => {
    const stale: string[] = [];
    if (now - Date.parse(offer.checkedAt) > OFFER_STALE_MS) stale.push("checked more than a day ago");
    if (dates && dates.kind === "dates") {
      if (!offer.dates) stale.push("dates not stated");
      else if (offer.dates.from !== dates.from || offer.dates.to !== dates.to) stale.push(`for ${offer.dates.from} to ${offer.dates.to}, not the requested dates`);
    }
    return { offer, stale };
  });
}

/** The lowest current, available price; null when none can be compared. */
export function bestOffer(statuses: readonly OfferStatus[], currencyCode?: string): ProductOffer | null {
  const current = statuses
    .filter((status) => status.stale.length === 0 && status.offer.stock !== "out-of-stock" && (!currencyCode || status.offer.currency === currencyCode))
    .map((status) => status.offer);
  if (!current.length) return null;
  return current.reduce((best, offer) => ((offer.total ?? offer.price) < (best.total ?? best.price) ? offer : best));
}

const norm = (value: string) => value.trim().toLowerCase();

/** Constraint accuracy from the product's own facts, independent of its image or wording. */
export function checkConstraint(product: Product, constraint: ProductConstraint, statuses: readonly OfferStatus[]): ConstraintResult {
  switch (constraint.kind) {
    case "max-price": {
      const best = bestOffer(statuses, constraint.currency);
      if (!best) return "unknown";
      return (best.total ?? best.price) <= constraint.value ? "pass" : "fail";
    }
    case "equals": {
      const value = product.variant[constraint.field] ?? product.specs?.[constraint.field];
      return value === undefined ? "unknown" : norm(value) === norm(constraint.value) ? "pass" : "fail";
    }
    case "includes": {
      const value = product.variant[constraint.field] ?? product.specs?.[constraint.field];
      return value === undefined ? "unknown" : norm(value).includes(norm(constraint.value)) ? "pass" : "fail";
    }
    case "dates":
      return statuses.some((status) => status.offer.dates?.from === constraint.from && status.offer.dates?.to === constraint.to) ? "pass" : "unknown";
  }
}

/** How retailers disagree for one product: a price range and stock that differs. */
export function offerConflicts(statuses: readonly OfferStatus[]): string[] {
  const current = statuses.filter((status) => status.stale.length === 0).map((status) => status.offer);
  const notes: string[] = [];
  const byCurrency = new Map<string, number[]>();
  for (const offer of current) byCurrency.set(offer.currency, [...(byCurrency.get(offer.currency) ?? []), offer.total ?? offer.price]);
  for (const [code, prices] of byCurrency) {
    const low = Math.min(...prices);
    const high = Math.max(...prices);
    if (high > low) notes.push(`Prices differ: ${formatMoney(low, code)} to ${formatMoney(high, code)}.`);
  }
  if (byCurrency.size > 1) notes.push(`Offers are in different currencies (${[...byCurrency.keys()].join(", ")}); they are not converted.`);
  const stocks = new Set(current.map((offer) => offer.stock).filter((stock) => stock !== "unknown"));
  if (stocks.has("out-of-stock") && (stocks.has("in-stock") || stocks.has("low"))) notes.push("Stock differs between retailers.");
  return notes;
}

export function formatMoney(value: number, code: string): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: code }).format(value);
  } catch {
    return `${value.toFixed(2)} ${code}`;
  }
}

export const STOCK_LABEL: Record<ProductOffer["stock"], string> = {
  "in-stock": "In stock",
  low: "Low stock",
  "out-of-stock": "Out of stock",
  unknown: "Stock unknown",
};

function variantText(product: Product): string {
  return Object.entries(product.variant)
    .map(([key, value]) => `${key}: ${value}`)
    .join(", ");
}

function constraintText(constraint: ProductConstraint): string {
  switch (constraint.kind) {
    case "max-price":
      return `${constraint.label}: at most ${formatMoney(constraint.value, constraint.currency)}`;
    case "dates":
      return `${constraint.label}: ${constraint.from} to ${constraint.to}`;
    default:
      return `${constraint.label}: ${constraint.kind === "equals" ? "" : "includes "}${constraint.value}`;
  }
}

/** The follow-up a More like this click places in the message box (the user edits and sends it). */
export function moreLikeThisDraft(component: ProductsComponent, state: ProductsState | undefined, product: Product): string {
  const constraints = effectiveConstraints(component, state);
  const rejected = component.products.filter((entry) => state?.rejected?.includes(entry.id)).map((entry) => `${entry.name} (${variantText(entry)})`);
  return [
    `Find more products like ${product.name} (${variantText(product)}).`,
    constraints.length ? `Keep these constraints: ${constraints.map(constraintText).join("; ")}.` : "",
    rejected.length ? `Not interested in: ${rejected.join("; ")}.` : "",
    "Give exact variants and sourced, timestamped offers.",
  ]
    .filter(Boolean)
    .join("\n")
    .slice(0, 2_000);
}

/** The buying guide the user reviews and saves: shortlisted (else all remaining) products with facts. */
export function buyingGuideMarkdown(component: ProductsComponent, state: ProductsState | undefined, now: number): string {
  const constraints = effectiveConstraints(component, state);
  const rejected = new Set(state?.rejected ?? []);
  const shortlisted = new Set(state?.shortlisted ?? []);
  const chosen = component.products.filter((product) => !rejected.has(product.id) && (shortlisted.size === 0 || shortlisted.has(product.id)));
  const lines = [
    `# Buying guide: ${component.title}`,
    "",
    `Offers researched ${component.queryAt}; guide written ${new Date(now).toISOString()}. Prices and stock are as quoted by each source and were not refreshed. Nothing was bought and no merchant was contacted.`,
    "",
  ];
  if (constraints.length) lines.push("## Requirements", "", ...constraints.map((constraint) => `- ${constraintText(constraint)}`), "");
  lines.push(shortlisted.size ? "## Shortlist" : "## Products", "");
  for (const product of chosen) {
    const statuses = offerStatuses(product, constraints, now);
    lines.push(`### ${product.brand ? `${product.brand} ` : ""}${product.name}`, "", `- Exact variant: ${variantText(product) || "not stated"}`);
    for (const constraint of constraints) lines.push(`- ${constraint.label}: ${checkConstraint(product, constraint, statuses)}`);
    for (const { offer, stale } of statuses)
      lines.push(
        `- Offer: ${offer.retailer}, ${formatMoney(offer.price, offer.currency)}${offer.total !== undefined ? ` (total ${formatMoney(offer.total, offer.currency)})` : ""}, ${STOCK_LABEL[offer.stock]}, checked ${offer.checkedAt}${offer.dates ? `, for ${offer.dates.from} to ${offer.dates.to}` : ""}${offer.url ? `, ${offer.url}` : ""}${stale.length ? ` — stale: ${stale.join("; ")}` : ""}`,
      );
    if (!product.offers.length) lines.push("- No offers found.");
    for (const note of offerConflicts(statuses)) lines.push(`- ${note}`);
    if (product.missing?.length) lines.push(`- Missing facts: ${product.missing.join("; ")}`);
    lines.push("");
  }
  if (rejected.size)
    lines.push("## Not interested", "", ...component.products.filter((product) => rejected.has(product.id)).map((product) => `- ${product.name} (${variantText(product)})`), "");
  return `${lines.join("\n").trimEnd()}\n`;
}

export { variantText, constraintText };
