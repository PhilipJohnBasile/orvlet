# Web page distiller (WebFetch)

## Goal

When `WebFetch` receives an HTML page, the model gets the page's main content as Markdown, not the
navigation, cookie banners, sidebars, related-article lists, share buttons and footers around it. The
distiller runs in the agent process on the fetched bytes; it makes no request, loads no script and
changes nothing about which URLs may be fetched, redirects, limits or the untrusted-content marking
of the result (`<untrusted-web-content tool="WebFetch">`).

## Rules

1. Comments and `script`, `style`, `noscript`, `template`, `svg`, `canvas` and `math` elements are
   removed before parsing (as before).
2. The HTML is parsed into a bounded element tree (at most 200,000 elements; void elements and
   unclosed tags are tolerated; a closing tag closes the nearest open element of that name).
3. **Boilerplate is dropped** everywhere: `nav`, `aside`, `form`, `button`, `select`, `input`,
   `textarea`, `iframe`, `dialog`, `menu`, `object`, `embed`; elements with `hidden`,
   `aria-hidden="true"`, an inline `display: none` or `visibility: hidden`, or a `role` of
   `navigation`, `banner`, `contentinfo`, `complementary`, `search`, `dialog`, `alert` or
   `alertdialog`; and elements whose `class` or `id` names boilerplate (cookie, consent, banner,
   newsletter, subscribe, popup, modal, share, social, related, recommend, comment, sidebar, promo,
   advert/`ad-`/`ads`, sponsor, breadcrumb, pagination, footer, masthead, skip-link) unless it also
   names content (article, content, entry, main, post, story, body, text, blog) and holds mostly
   non-link text. `header` and `footer` are dropped unless they are inside the chosen content.
4. **Main content.** A single `article` (or the largest of several, when it holds at least half of
   their text) with at least 250 characters of text is the content; otherwise `main` or
   `[role=main]`; otherwise the best-scored block: every `p`, `pre`, `blockquote`, `li` and `td`
   with at least 25 characters of text adds `1 + commas + min(3, length / 100)` to its parent and
   half to its grandparent; each block's score is adjusted by ±25 for content or boilerplate names in
   its class or id and multiplied by `1 − link density` (characters inside links / all characters).
5. **Fallback.** When the chosen content has fewer than 250 characters of text, or less than 20 % of
   the page's text (after boilerplate removal) and fewer than 1,000 characters, the whole page minus
   boilerplate is used instead, so short or unusual pages are never emptied.
6. The page `<title>` becomes a `# Title` line when the content has no level-1 heading. The result
   is converted to Markdown by the existing converter (headings, links, lists, paragraphs).

## Bounds

The distiller is iterative and linear: a single-pass parser (a tag ends at the next `>`; a stray
closing tag costs nothing), comments and hidden elements removed in one pass, text and link lengths
computed once bottom-up, iterative pruning and serialization. It gives up with `DistillBudgetError`
when nesting exceeds 1,000 levels or it runs longer than one second; WebFetch then converts the whole
page as it did before the distiller existed. Attribute strings longer than 4,096 characters are not
searched for class, id, role or style.

## Verification

`apps/orvlet-cli/packages/core/test/webfetch-distill.test.ts`: a news-style page with navigation,
cookie banner, sidebar, share bar, related links and footer keeps only the article; a blog page
without `article`/`main` picks the scored post body; a short page falls back to the whole page;
hidden and `aria-hidden` elements and `role=navigation` are dropped; the title is added once; a
malformed page with unclosed tags still distills. `webfetch-distill-bounds.test.ts`: 5,000 nested
`div`s fall back without overflowing the stack, 1,500 nested list items with 2 MB of text, 50,000
unclosed `<script>` and comment openings, 200,000 unclosed tags and a zero time budget all finish
within their time limits.
