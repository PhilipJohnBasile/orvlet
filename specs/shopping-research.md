# Interactive shopping research and comparison

Parity row 1516. The model researches products and offers with its normal tools. The answer then
presents requirements, an optional visual reference, products with exact variants and sourced,
timestamped offers, user feedback and a buying guide the user reviews and saves. The card is local:
it never buys, contacts a merchant, opens or fetches a link, or refreshes an offer.

## Card

`products` is an `orvlet-ui` card type (specs/intelligent-answers.md, "Learning and domain cards"),
described by one Full-guidance line.

- **Record**: `queryAt` (ISO time with zone) and up to 8 constraints:
  - `max-price` (value, ISO currency);
  - `equals` or `includes` (a variant or spec key and a value);
  - `dates` (from ≤ to, for stays and bookings).

  An optional `reference` image (a project file the user gave, with a description), and 1–24 products
  with unique ids. Each product has a name, optional brand, an exact `variant` (≤ 8 key/value
  strings), `specs` (≤ 16), an optional project image, and up to 8 offers. Each offer has a retailer,
  price, optional total with fees, currency, stock (in-stock, low, out-of-stock or unknown),
  `checkedAt`, an optional link (text only) and optional dates. A product may list missing facts.
  Unknown keys and duplicate ids are refused with their path.
- **Requirements are checked from facts** (`checkConstraint`), independent of images or wording:
  - max-price compares the best current, available offer in that currency (total when given);
  - equals/includes compare the variant or spec value case-insensitively;
  - dates require an offer for exactly those dates.

  Each product shows Meets / Does not meet / Unknown per requirement. A missing fact or a currency
  mismatch is Unknown, never a guess.
- **Changing requirements** edits the values in the card (price on Enter or blur, text values, the two
  dates). Every product is re-checked at once.
- **Stale offers**: an offer checked more than 24 hours before the card was shown, or one for other
  dates than the requested ones (or with no dates when dates are requested), is marked stale with the
  reason. It is excluded from the best offer, from the price check and from the retailer-conflict notes.
  No availability is invented.
- **Conflicts**: for current offers the card states differing prices (range per currency), offers in
  different currencies (never converted) and stock that differs between retailers.
- **Feedback**: **Not interested** hides a product (Show/Hide not interested; undo) and removes it
  from the shortlist. **Shortlist** marks candidates; selecting never buys. **More like this** (only in
  an assistant answer with a conversation target) places an editable draft in the message box through
  the follow-up target (specs/intelligent-answers.md, "Follow-up drafts"). The draft names the
  product's exact variant, the current requirements and the rejected products; the user reviews and
  sends it, so the next research turn changes the candidates. It reports the same placement outcomes,
  and nothing is sent automatically.
- **Buying guide**: **Save buying guide…** writes Markdown through the platform save dialog, only on
  that click. It covers the research and guide times, the requirements, the shortlisted products (or
  all remaining ones), their exact variants, per-requirement results, every offer with price, total,
  stock, time, dates, link and stale reasons, conflicts and missing facts, and the products marked not
  interested. It states that prices were not refreshed and nothing was bought or shared with a
  merchant. A cancelled or failed save says so.
- **Preferences**: the card uses only the requirements in its own record and the user's edits in this
  view. It reads no saved preference or memory, so there is no preference access to revoke here. A
  research turn's memory use follows the existing memory controls.
- **State**: requirement edits, feedback, shortlist and show-hidden live in the answer interaction
  store, are re-validated on read, and are not persisted across restarts.

## Acceptance

- Model tests: validation and refusals; requirement checks (pass, fail, unknown, currency mismatch,
  dates); stale reasons (age, other dates, missing dates); best offer skipping stale and out-of-stock
  offers; conflict notes; the More like this draft; the buying guide.
- Card tests in the real answer block: requirement edits re-checking products, an offer turning stale
  when the dates change, Not interested and undo, shortlist, More like this placing one draft through
  the target (and absent without one), a guide saved only on click with the expected text, no fetch,
  no form, no purchase control.
- Real Electron (isolated profile, scripted loopback model with conflicting synthetic retailer offers):
  check the conflicts, variants, times and links; change a price and the dates; reject and undo; place
  More like this and send it so the scripted model returns changed candidates; save the guide to a
  stubbed path and check it. Controls send no model request until the user sends the draft.

The scripted model makes no claim about real product research quality.
