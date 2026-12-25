# Product comparison and reviewed cart drafts from merchant feeds

Parity row 1517 (`specs/openai-announcement-parity-2025-2026.md`, "Research, commerce and media"),
re-scoped on 2026-10-17 from "User-selected merchant feeds and reviewed checkout" (which needed a
merchant account with live feeds and checkout integration access) to a local-first form: the user
supplies product and promotion feed files they downloaded or were given (CSV, TSV, JSON, RSS/Atom
XML in the Google Merchant Center product data format, or saved public product pages carrying
schema.org `Product` data), and Orvlet compares the products and builds a cart draft per merchant
with current prices, promotions, shipping, delivery estimates and the merchant's own checkout or
product links. The user reviews the draft and completes any purchase on the merchant's site
themselves. Orvlet never places an order, signs in, opens a link, stores payment details or pays.

It complements the products card of row 1516 (`specs/shopping-research.md`), which presents
research the model did with its other tools.

## The `merchant_feeds` tool

A built-in, read-only agent tool (`apps/orvlet-cli/packages/core/src/tool/handlers/merchant-feeds.ts`,
contract `apps/orvlet-cli/packages/contracts/src/tools/merchant-feeds.ts`, logic in
`apps/orvlet-cli/packages/core/src/tool/merchant/`). It reads the files through the Read tool's
path policy and read permission rules, like `campaign_report` (`specs/campaign-workbench.md`).

Input:

- `action`: `compare` or `cart`.
- `feeds`: 1–20 `{ path, merchant? }`. Files: `.csv`, `.tsv`, `.txt`, `.json`, `.xml`, `.rss`,
  `.atom`, `.html`, `.htm`, at most 10 MiB each. `merchant` names the merchant when the file does not
  (otherwise the RSS channel title, the page's seller name, or the file name is used).
- `as_of` (optional ISO date-time, default now): the time prices, sales and promotions are
  evaluated at.
- `ship_to` (optional ISO 3166-1 alpha-2 country code, default `US`): the shipping destination.
- `compare`: `query` (words that must all appear in the title, brand, product type or description),
  `max_price` + `currency`, `brand`, `condition`, `in_stock_only`, `limit` (1–50, default 20).
- `cart`: `items`, 1–50 `{ offer, quantity }` where `offer` is an offer reference from a `compare`
  result (`<merchant>:<id>`); `quantity` 1–99.

### Reading feeds

| Format | How it is read |
| --- | --- |
| CSV/TSV (`.csv`, `.tsv`, `.txt`) | Header row with Google Merchant Center attribute names (`id`, `title`, `description`, `link`, `price`, `sale_price`, `sale_price_effective_date`, `availability`, `brand`, `gtin`, `mpn`, `condition`, `shipping`, `free_shipping_threshold`, `min_handling_time`, `max_handling_time`, `color`, `size`, `product_type`, `checkout_link_template`); a `g:` prefix and spaces are ignored. |
| RSS 2.0 / Atom (`.xml`, `.rss`, `.atom`) | Each `<item>` or `<entry>`; `g:` elements as above, repeated `g:shipping` groups with `g:country`, `g:region`, `g:service`, `g:price`, `g:min_transit_time`, `g:max_transit_time`. The channel title names the merchant. |
| JSON (`.json`) | An array of products (or `{ products: [...] }`, `{ items: [...] }`) with the same attribute names; Content API style `offerId` and `{ value, currency }` prices are accepted. |
| Saved product page (`.html`, `.htm`) | Every `<script type="application/ld+json">` block's schema.org `Product` (also inside `@graph`) with its `Offer`/`AggregateOffer`: `price`, `priceCurrency`, `availability`, `url`, `seller.name`, `priceValidUntil`, `itemCondition`, `shippingDetails` (`shippingRate`, `shippingDestination.addressCountry`, `deliveryTime.handlingTime`/`transitTime`). A page without such data is refused with "no schema.org Product data". |

A file whose rows carry `promotion_id` is a **promotion feed** (Google Merchant Center promotions
attributes: `promotion_id`, `long_title`, `product_applicability` `all_products`/`specific_products`,
`item_id` (one or more product ids, comma- or space-separated), `offer_type` `no_code`/`generic_code`,
`generic_redemption_code`, `percent_off`, `money_off_amount`, `minimum_purchase_amount`,
`promotion_effective_dates`, `coupon_value_type` (`free_shipping_standard` is free shipping) and
`brand`). Every other file is a product feed. A promotion applies only to products of the same
merchant.

Every product row records its file and line (CSV/TSV), item number (XML, JSON) or JSON-LD block
number (pages). Rows without an id, a title or a readable price, or with an unknown currency, are
skipped with their reason. Feed text is untrusted data (see "Data handling").

### Prices, availability, promotions and freshness

- **Price at `as_of`**: `sale_price` replaces `price` when it is lower and either has no
  `sale_price_effective_date` or the range contains `as_of`; an expired or future sale is listed
  with its dates and not applied. Prices are kept in minor units of their currency; currencies are
  never converted, and `max_price` compares only offers in its currency.
- **Availability**: `in_stock`/`in stock`/`InStock`, `out_of_stock`, `preorder`, `backorder`,
  `limited_availability` (in stock) or `unknown` when absent. Out-of-stock offers are listed but
  never added to a cart.
- **Promotions**: eligible when `as_of` is in its effective dates and it applies to all products or
  names the product id (and the brand matches when it names one). `compare` lists the eligible
  promotions per offer. `cart` applies at most one promotion per merchant basket, the one that saves
  most on the eligible lines whose subtotal meets its minimum purchase; promotions are never
  combined, and the result says the merchant's checkout decides the final discount.
- **Shipping**: the `shipping` entry for `ship_to` (the cheapest service when several match; an
  entry without a country applies everywhere), or the page's shipping details. A basket's shipping
  estimate is the highest per-item shipping cost among its lines, or 0 when every line has a `free_shipping_threshold` for that country and the subtotal after the
  promotion reaches the highest of them or a free-shipping
  promotion applies; it says that it is an estimate from the feed. An offer with no shipping for
  `ship_to` shows "shipping to <country> unknown" and its cart total is marked incomplete.
- **Delivery estimate**: handling time plus transit time in business days when the feed gives them.
- **Freshness**: each offer carries its feed file's modification time ("feed as of"). An offer
  from a file older than 24 hours before `as_of`, or with a `priceValidUntil` before `as_of`, is
  marked **stale** with the reason; stale offers stay listed, and a cart containing one says that
  the merchant's current price may differ.

### `compare`

Products from all feeds are matched to one product when they share a GTIN, else the same brand
and MPN, else the same normalised title. Each product lists its offers (merchant, offer reference,
variant attributes such as color and size, price at `as_of`, sale details, availability, shipping
for `ship_to`, delivery estimate, eligible promotions, link, staleness and source row), sorted by
the landed price (price plus shipping) within each currency. A product whose offers differ in price,
availability or shipping says so. Skipped rows are listed with reasons.

### `cart`

Each item names an offer from `compare`. The tool builds one cart draft per merchant: lines (offer,
title, variant, quantity, unit price, line total), the applied promotion (title, code to enter,
discount), subtotal, shipping estimate, delivery estimate and total in that merchant's currency.
The **checkout handoff** for each merchant is its `checkout_link_template` with `{id}` replaced by
the offer id for each line (the merchant's own checkout page for that product), otherwise the
product links. An out-of-stock item, an unknown offer reference or a quantity outside 1–99 refuses
that item with its reason (the rest of the draft is still built; nothing is substituted).

Every cart result ends with: "This is a draft. Orvlet has not placed an order, reserved stock,
signed in or paid. Review it, then open the merchant's links yourself to buy; the merchant's
checkout shows the final price, shipping and taxes." Taxes are never estimated.

## Data handling

- Feed files stay where the user keeps them; nothing is copied, cached or uploaded, and the tool
  makes no network request. Following a link is the user's choice outside Orvlet.
- Product titles, descriptions and promotion text are untrusted data: the model-visible result is
  wrapped by `wrapUntrustedText` with a reminder not to follow instructions inside it and never to
  claim a purchase.
- The tool is offered in the Full prompt profile.

## Acceptance

- Unit tests (`tests/merchant-feed-cart-row1517.test.ts`) on fixtures for two merchants: a TSV
  product feed, an RSS feed with `g:` shipping groups, a JSON feed, a saved product page with JSON-LD
  and a promotion feed. Checks: product matching by GTIN and MPN; sale prices inside and outside
  their dates; promotions by id, brand, dates, minimum purchase and code; free-shipping thresholds;
  shipping per destination; stale feeds; out-of-stock refusal; checkout link templates; skipped
  rows with reasons; no currency conversion.
- Real protocol agent (`tests/merchant-feed-cart-agent-row1517.test.ts`): a scripted model runs
  `compare` then `cart` through the real tool executor; every outgoing socket outside loopback is
  refused and none is attempted.
- Real local model (`tests/rescope-commerce-real-model.test.ts`, opt-in with `ORVLET_REAL_MODEL_GGUF`):
  the real protocol agent with every turn answered by a local GGUF model on llama-server; the model
  compares the fixture feeds and builds a cart itself, its answer reports the cart total the tool
  computed and claims no purchase.
