// ============================================================
// merchant_feeds — product comparison and reviewed cart drafts from merchant feed files the user
// supplies (specs/merchant-feed-cart.md, parity row 1517). Read-only: no order, no sign-in, no
// payment, no network request.
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

export const MERCHANT_FEEDS_TOOL_NAME = "merchant_feeds";
export const MERCHANT_FEED_MAX_BYTES = 10 * 1024 * 1024;
export const MERCHANT_AVAILABILITY = ["in_stock", "out_of_stock", "preorder", "backorder", "unknown"] as const;
export type MerchantAvailability = (typeof MERCHANT_AVAILABILITY)[number];

const currencyCode = z.string().regex(/^[A-Za-z]{3}$/u, "Use a three-letter ISO 4217 currency code.");

export const MerchantFeedsInputSchema = z
  .object({
    action: z.enum(["compare", "cart"]),
    feeds: z
      .array(z.object({ path: z.string().min(1), merchant: z.string().min(1).max(120).optional() }).strict())
      .min(1)
      .max(20)
      .describe("Product and promotion feed files or saved product pages the user supplied"),
    as_of: z.string().datetime({ offset: true }).optional().describe("Time prices and promotions are evaluated at (default now)"),
    ship_to: z.string().regex(/^[A-Za-z]{2}$/u).optional().describe("Destination country, ISO 3166-1 alpha-2 (default US)"),
    query: z.string().max(300).optional().describe("compare: words that must all appear in the product"),
    max_price: z.number().positive().optional(),
    currency: currencyCode.optional().describe("compare: currency of max_price"),
    brand: z.string().max(120).optional(),
    condition: z.enum(["new", "refurbished", "used"]).optional(),
    in_stock_only: z.boolean().optional(),
    limit: contractInteger().min(1).max(50).optional(),
    items: z
      .array(z.object({ offer: z.string().min(1).max(300), quantity: contractInteger().min(1).max(99) }).strict())
      .max(50)
      .optional()
      .describe("cart: offer references from a compare result with quantities"),
  })
  .strict();
export type MerchantFeedsInput = z.infer<typeof MerchantFeedsInputSchema>;
export const MerchantFeedsInputJsonSchema = lazyToolJsonSchema(MerchantFeedsInputSchema);

export const MerchantSourceRefSchema = z
  .object({ file: z.string(), line: contractInteger().positive().optional(), item: contractInteger().positive().optional() })
  .strict();
export type MerchantSourceRef = z.infer<typeof MerchantSourceRefSchema>;

export const MerchantMoneySchema = z.object({ amount: z.number(), currency: z.string() }).strict();
export type MerchantMoney = z.infer<typeof MerchantMoneySchema>;

export const MerchantPromotionViewSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    code: z.string().nullable(),
    kind: z.enum(["percent_off", "money_off", "free_shipping"]),
    percentOff: z.number().nullable(),
    moneyOff: MerchantMoneySchema.nullable(),
    minimumPurchase: MerchantMoneySchema.nullable(),
    validUntil: z.string().nullable(),
    source: MerchantSourceRefSchema,
  })
  .strict();
export type MerchantPromotionView = z.infer<typeof MerchantPromotionViewSchema>;

export const MerchantOfferSchema = z
  .object({
    offer: z.string(),
    merchant: z.string(),
    id: z.string(),
    title: z.string(),
    variant: z.record(z.string(), z.string()),
    price: MerchantMoneySchema,
    regularPrice: MerchantMoneySchema,
    sale: z.object({ applied: z.boolean(), price: MerchantMoneySchema, from: z.string().nullable(), to: z.string().nullable(), note: z.string() }).strict().nullable(),
    availability: z.enum(MERCHANT_AVAILABILITY),
    shipping: z.object({ cost: MerchantMoneySchema, service: z.string().nullable(), freeOver: MerchantMoneySchema.nullable() }).strict().nullable(),
    delivery: z.string().nullable(),
    landed: MerchantMoneySchema.nullable(),
    promotions: z.array(MerchantPromotionViewSchema),
    link: z.string().nullable(),
    checkoutLink: z.string().nullable(),
    feedAsOf: z.string().nullable(),
    stale: z.string().nullable(),
    source: MerchantSourceRefSchema,
  })
  .strict();
export type MerchantOffer = z.infer<typeof MerchantOfferSchema>;

export const MerchantProductSchema = z
  .object({
    key: z.string(),
    title: z.string(),
    brand: z.string().nullable(),
    gtin: z.string().nullable(),
    mpn: z.string().nullable(),
    offers: z.array(MerchantOfferSchema),
    differences: z.array(z.string()),
  })
  .strict();
export type MerchantProduct = z.infer<typeof MerchantProductSchema>;

export const MerchantCartLineSchema = z
  .object({
    offer: z.string(),
    title: z.string(),
    variant: z.record(z.string(), z.string()),
    quantity: contractInteger().positive(),
    unitPrice: MerchantMoneySchema,
    lineTotal: MerchantMoneySchema,
    availability: z.enum(MERCHANT_AVAILABILITY),
    stale: z.string().nullable(),
    link: z.string().nullable(),
    source: MerchantSourceRefSchema,
  })
  .strict();

export const MerchantCartSchema = z
  .object({
    merchant: z.string(),
    currency: z.string(),
    lines: z.array(MerchantCartLineSchema),
    subtotal: MerchantMoneySchema,
    promotion: z.object({ promotion: MerchantPromotionViewSchema, discount: MerchantMoneySchema }).strict().nullable(),
    shipping: MerchantMoneySchema.nullable(),
    shippingNote: z.string(),
    delivery: z.string().nullable(),
    total: MerchantMoneySchema,
    complete: z.boolean(),
    checkout: z.array(z.object({ offer: z.string(), url: z.string(), kind: z.enum(["checkout", "product"]) }).strict()),
    warnings: z.array(z.string()),
  })
  .strict();
export type MerchantCart = z.infer<typeof MerchantCartSchema>;

export const MerchantFeedSourceSchema = z
  .object({
    file: z.string(),
    kind: z.enum(["products", "promotions"]),
    format: z.enum(["delimited", "xml", "json", "html"]),
    merchant: z.string(),
    sha256: z.string(),
    modifiedAt: z.string().nullable(),
    entries: contractInteger().nonnegative(),
    skipped: contractInteger().nonnegative(),
  })
  .strict();

export const MerchantFeedsOutputSchema = z
  .object({
    action: z.enum(["compare", "cart"]),
    asOf: z.string(),
    shipTo: z.string(),
    sources: z.array(MerchantFeedSourceSchema),
    products: z.array(MerchantProductSchema),
    carts: z.array(MerchantCartSchema),
    refused: z.array(z.object({ offer: z.string(), reason: z.string() }).strict()),
    skipped: z.array(z.object({ source: MerchantSourceRefSchema, reason: z.string() }).strict()),
    notice: z.string(),
  })
  .strict();
export type MerchantFeedsOutput = z.infer<typeof MerchantFeedsOutputSchema>;
export const MerchantFeedsOutputJsonSchema = lazyToolJsonSchema(MerchantFeedsOutputSchema);
