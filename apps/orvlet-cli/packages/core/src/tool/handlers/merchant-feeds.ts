// ============================================================
// merchant_feeds (specs/merchant-feed-cart.md, parity row 1517): compares products from merchant
// feed files the user supplied and builds reviewed cart drafts with the merchant's own checkout
// or product links. Read-only: no order, sign-in, payment or network request.
// ============================================================

import {
  MERCHANT_FEED_MAX_BYTES,
  MERCHANT_FEEDS_TOOL_NAME,
  MerchantFeedsInputJsonSchema,
  MerchantFeedsInputSchema,
  MerchantFeedsOutputJsonSchema,
  MerchantFeedsOutputSchema,
  type MerchantFeedsOutput,
} from "@orvlet/contracts";
import { buildCarts, CART_NOTICE, compareProducts, COMPARE_NOTICE } from "../merchant/catalog.js";
import { MerchantFeedError, parseMerchantFeed, type FeedProduct, type FeedPromotion } from "../merchant/feeds.js";
import { formatMerchantFeeds } from "../merchant/format.js";
import { readUserDataFile, UserDataFileError } from "../tabular/user-file.js";
import type { ToolEntry, ToolExecutionContext, ToolHandlerFailure } from "../types.js";

const FEED_EXTENSIONS = [".csv", ".tsv", ".txt", ".json", ".xml", ".rss", ".atom", ".html", ".htm"] as const;

const DESCRIPTION = [
  "Compares products from merchant product and promotion feed files the user supplied (Google Merchant Center attributes",
  "as CSV/TSV, RSS/Atom XML or JSON, or saved product pages with schema.org Product data) and builds cart drafts per",
  "merchant. action compare: products matched across merchants by GTIN or brand+MPN, each offer with its price at as_of",
  "(sales inside their dates), availability, shipping to ship_to, delivery estimate, eligible promotions, feed time,",
  "staleness and source row. action cart: items are offer references from compare with quantities; returns lines,",
  "the best single promotion, shipping estimate, total before taxes and the merchant's checkout or product links.",
  "Read-only: it never orders, signs in, pays, opens a link or fetches anything; the user buys on the merchant's site.",
].join(" ");

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: 1, message };
}

const handler = async (input: unknown, context: ToolExecutionContext): Promise<unknown> => {
  const parsed = MerchantFeedsInputSchema.safeParse(input);
  if (!parsed.success) {
    return failure(`Invalid merchant_feeds input: ${parsed.error.issues.map((issue) => `${issue.path.map(String).join(".") || "input"}: ${issue.message}`).join("; ")}`);
  }
  const request = parsed.data;
  if (request.action === "cart" && (!request.items || request.items.length === 0)) return failure("cart needs items: offer references from a compare result with quantities.");
  if (request.max_price !== undefined && !request.currency) return failure("max_price needs currency (prices are never converted).");
  const asOf = request.as_of ? Date.parse(request.as_of) : Date.now();
  const shipTo = (request.ship_to ?? "US").toUpperCase();
  const products: FeedProduct[] = [];
  const promotions: FeedPromotion[] = [];
  const sources: MerchantFeedsOutput["sources"] = [];
  const skipped: MerchantFeedsOutput["skipped"] = [];
  for (const feed of request.feeds) {
    try {
      const file = await readUserDataFile(feed.path, context, { maxBytes: MERCHANT_FEED_MAX_BYTES, extensions: FEED_EXTENSIONS, toolName: MERCHANT_FEEDS_TOOL_NAME });
      const parsedFeed = parseMerchantFeed({ file: file.shown, text: file.text, ...(feed.merchant ? { merchant: feed.merchant } : {}), modifiedMs: file.modifiedMs });
      products.push(...parsedFeed.products);
      promotions.push(...parsedFeed.promotions);
      skipped.push(...parsedFeed.skipped);
      sources.push({
        file: file.shown,
        kind: parsedFeed.kind,
        format: parsedFeed.format,
        merchant: parsedFeed.merchant,
        sha256: file.sha256,
        modifiedAt: file.modifiedAt,
        entries: parsedFeed.products.length + parsedFeed.promotions.length,
        skipped: parsedFeed.skipped.length,
      });
    } catch (error) {
      if (error instanceof UserDataFileError || error instanceof MerchantFeedError) return failure(error.message);
      throw error;
    }
  }
  const duplicate = new Set<string>();
  for (const product of products) {
    const ref = `${product.merchant}:${product.id}`;
    if (duplicate.has(ref)) return failure(`Two feed rows of ${JSON.stringify(product.merchant)} share the id ${JSON.stringify(product.id)}; name the merchant of each feed with feeds[].merchant or remove the duplicate.`);
    duplicate.add(ref);
  }
  const base = { action: request.action, asOf: new Date(asOf).toISOString(), shipTo, sources, skipped };
  if (request.action === "compare") {
    return MerchantFeedsOutputSchema.parse({
      ...base,
      products: compareProducts(products, promotions, request, asOf, shipTo),
      carts: [],
      refused: [],
      notice: COMPARE_NOTICE,
    });
  }
  const { carts, refused } = buildCarts(products, promotions, request.items!, asOf, shipTo);
  return MerchantFeedsOutputSchema.parse({ ...base, products: [], carts, refused, notice: CART_NOTICE });
};

export const merchantFeedsToolEntry: ToolEntry = {
  capability: "Compare products from merchant feed files and build reviewed cart drafts",
  metadata: {
    name: MERCHANT_FEEDS_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 60_000,
    maxOutputBytes: 400_000,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
    allowedInPlanMode: true,
  },
  handler,
  formatModelContent: (output) => formatMerchantFeeds(output),
  inputSchema: MerchantFeedsInputJsonSchema,
  outputSchema: MerchantFeedsOutputJsonSchema,
  runtimeInputSchema: MerchantFeedsInputSchema,
  runtimeOutputSchema: MerchantFeedsOutputSchema,
  permission: {
    permission: "read",
    reason: "merchant_feeds only reads the feed files the user supplied; it opens no socket, writes nothing and buys nothing",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["input"],
    alwaysAllowPatternSources: ["input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 400_000, maxModelBytes: 120_000, strategy: "truncate", preview: { maxBytes: 120_000, direction: "head" } },
  timeout: { defaultMs: 60_000, maxMs: 60_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "merchant_feeds was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
