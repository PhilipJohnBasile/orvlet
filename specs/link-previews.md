# Link preview cards

## Goal

A web link in an assistant message can show a small card with the page's title, description and
image, so the user can tell where a link goes before opening it. Fetching a preview tells the site
that someone is looking at that URL (and the URL itself can carry conversation data), so previews
are **off by default** and, when on, can be limited to domains the user lists.

## Setting

Settings → **Privacy** → **Link previews**:

- `linkPreviewMode`: `off` (default), `allowedDomains` (only the listed domains) or `all`.
- `linkPreviewAllowedDomains`: at most 200 domain names. An entry `example.com` matches
  `example.com` and every subdomain (`docs.example.com`); entries are lower-cased, a leading `*.`
  or `.` is ignored, and an entry that is not a plain host name is dropped when the setting is saved.
- The page says: "A preview loads the page from the site, which learns that the link was viewed.
  Nothing is loaded while previews are off."

Changing the setting applies at once in every window (Main keeps the policy it was given at startup
and every settings patch). After an effective policy change and cache invalidation, Main notifies
existing main/task windows through `SettingsChanged`. Each window rereads its own settings service;
this read-only projection never sends another settings write or broadcast.

## Where cards appear

- Under a finished (not streaming) assistant message, for at most 3 distinct `http`/`https` URLs in
  its text (Markdown links and bare URLs, outside code), in the order they appear, and only for a
  URL with provenance: exactly that address appeared earlier in the same conversation in the user's
  own input or in a WebFetch or WebSearch result (`link-preview-provenance.ts`,
  `specs/url-provenance-admission.md`). An address the model wrote itself is never fetched.
- A card shows the site's host, the title (at most 200 characters), the description (at most 300
  characters) and the image when the page has one. Pressing the card opens the URL the same way the
  link in the message does. A URL whose preview fails or has neither title nor description
  shows no card; the link itself is unchanged.
- Nothing is requested for a URL the policy refuses; the renderer asks Main only when the mode is
  not `off`, and Main enforces the policy again.

## Fetching (Main)

`orvlet:link-preview-fetch` (`IPlatformService.fetchLinkPreview(url)`) runs in Main
(`packages/desktop/src/main/linkPreview/`), never in the renderer, so no page code, cookie jar or
session is involved:

- Policy: the URL must be `http:` or `https:` without user name or password, on the default or an
  explicit port, and allowed by the current mode and domain list. Each redirect (at most 3) is
  checked again.
- Restricted profile (`specs/restricted-profile.md`): while it is on, every request (the page, each
  redirect hop and the image) also needs an embed exception for its host; the file is read again
  before each request.
- Address check: the host name is resolved once and the connection is made to that address
  (no second lookup, so DNS rebinding cannot switch it). Loopback, private (RFC 1918, CGNAT
  100.64/10), link-local, unique-local, multicast, unspecified and other non-public addresses are
  refused, so a link cannot make Orvlet probe the local network. Tests replace this check with a
  test-only override to reach a fake site on `127.0.0.1`.
- Request: `GET` with `Accept: text/html`, `Accept-Encoding: identity`, a fixed
  `User-Agent: Orvlet link preview`, and nothing else: no cookies, no `Referer`, no authorization,
  no connection reuse. It is made directly, not through the configured HTTP proxy (a network that
  only allows proxied traffic shows no previews).
- Limits: 5 s for the whole preview (page, redirects and image); the page must be `text/html` and
  at most 512 KiB is read (reading stops at `</head>`); the image at most 1 MiB, only
  `image/png`, `image/jpeg`, `image/gif` or `image/webp` whose first bytes match that type (SVG is
  never loaded). At most 4 previews are fetched at once.
- Servers may ignore `Accept-Encoding: identity`. Main accepts a single `gzip`, `deflate`, or `br`
  content encoding using asynchronous native streams. Encoded and decoded bytes each obey the
  page/image cap and the same deadline and cancellation signal. Compressed responses must reach a
  valid decoder end before acceptance; malformed/truncated streams and expansion beyond the cap
  are refused, even when an early HTML prefix contains metadata. Identity HTML retains bounded
  early head parsing. Unsupported/stacked encodings produce no preview. No decoded body is saved.
- Parsing: the page is never rendered and no script runs. Only `<title>`, `og:title`,
  `og:description`, `description`, `og:site_name`, `og:image` and `twitter:image` are read with a
  bounded head-only text parser, HTML entities decoded and whitespace collapsed. Body metadata
  cannot populate a card after a compressed response has been fully decoded. The image URL is resolved
  against the final page URL and is subject to the same policy and address checks.
- The image is returned as a `data:` URL (the renderer's content security policy already allows
  `data:` images), so the renderer never contacts the site.
- Cache: in memory in Main, at most 200 URLs, 1 hour for a preview and 10 minutes for a failure.
  Nothing is written to disk. Every effective preview policy change clears it and advances Main's policy
  generation. Repeated delivery of the same normalized policy is idempotent and preserves active
  requests. Main is the sole cache owner; renderer components retain only their current render
result, never a second window-lifetime cache.

## Policy changes and asynchronous ownership

Each request belongs to the policy generation at admission. A policy change aborts active requests
and invalidates queued work. Admission is checked again after waiting for a concurrency slot, after
DNS resolution, before each page/image/redirect request, and before returning or caching a result.
The DNS wait shares the preview deadline; late resolution cannot open a connection. A request from
an older generation cannot populate the new cache, reuse a new request's identity, or return a card,
including when the user changes off and back on before it finishes. Already sent bytes cannot be
retracted. Policy revocation starts no further request or automatic retry.

Renderer results are tied to the exact message, streaming state, policy and platform service used
to request them. A changed input immediately hides the old cards; a late result from the previous
input is discarded. Changing the policy asks Main afresh only for currently allowed finished-message
links. Remounting uses Main's bounded TTL cache, rather than retaining an unbounded-age renderer
answer. A failed preview does not retry while those inputs remain unchanged.

## Failure semantics

A refused, failed, timed-out or oversized preview returns `{ ok: false, reason }` and shows no card.
Nothing is retried automatically.

## Verification

`tests/link-preview.test.ts` against a fake site on `127.0.0.1` (test-only address override):
title/description/image extraction, the image as a data URL, no cookies or referrer sent, the
policy (off, allowed domains with subdomains, all), redirects re-checked, private addresses refused
without the override, size and time limits, SVG and mismatched image types refused, the cache, and
the renderer's URL extraction (Markdown links, bare URLs, code excluded, at most 3).

Additional focused coverage in `tests/link-preview-policy.test.ts`,
`tests/link-preview-compression.test.ts`, and `packages/ui/test/linkPreviewCards.test.ts` exercises
policy revocation during DNS/queue/response, same-policy return, idempotent settings delivery,
success/failure TTLs, gzip/deflate/Brotli pages and raster images, separate byte caps, malformed and
truncated streams, body-only metadata refusal, late renderer results, platform replacement,
remounts and failed-result no-retry behavior.

`scripts/verify-link-previews-host.mjs` runs the source desktop with an isolated profile, normal
Local Hosts, production Main policy and genuine public Python.org HTTPS metadata/image. It leaves
DNS pinning, address restrictions and TLS checks intact; its local site is used only to prove
refusal. Passive request observations record header-presence booleans rather than credentials.

### Qualified source application, 2026-09-27

- Root actual execution `69937` exited 0 with **6/6 groups passed**. Receipt:
  `$TMPDIR/orvlet-acp-test-SgcZuU/receipt.json`;
  the same directory retains `public-preview.png`, visually inspected by the parent reviewer.
- Default off produced no preview GET. Explicit allowlisting rendered the public title,
  description, and a genuinely decoded **200×200 PNG data image**. A loopback URL included in
  that allowlist still produced **zero local-site requests** through the production address check.
- Two independent normal tasks in separate Local Hosts shared Main's cache. Off removed both
  open cards; re-enable fetched one new page/image pair shared by both. Clicking the card opened
  the normal Main-owned embedded browser at the public URL.
- Two source-desktop processes (`39406`, `39934`) exercised shutdown/restart. Task history and
  the explicit domain preference persisted; the restored card rendered, and revocation remained
  available without another model turn. Exactly two scripted conversation turns were used.
- Across initial load, re-enable and restart, the observer recorded **six preview GETs** (three
  page/image pairs), with no Cookie, Authorization or Referer headers. Renderer errors and cleanup
  errors were both empty. No native model inference or model-quality claim is involved.
- Root focused suites passed **22/22**:
  `/private/tmp/orvlet-link-preview-compression-root-final.log`. The current desktop build
  `47195` exited 0 (`/private/tmp/orvlet-link-preview-compression-build.log`). Parent aggregate
  typecheck and architecture checks passed; lint had zero errors and 87 existing warnings.

Adverse evidence is retained: `orvlet-acp-test-350oDx/receipt.json` exposed the genuine product
defect where gzip bytes were parsed as HTML despite `Accept-Encoding: identity`. Earlier attempts
`C7fZXb` and `7viDkQ` exposed fixture assumptions about Electron dynamic import and the transcript's
custom link control. `sMmCRa` already passed the public metadata/image gate, then exposed a fixture
assumption that a new window owned the first window's project/task. The final fixture creates an
independent second task through its normal composer; it does not inject or merge workspace state.

These checks qualify the source desktop and the named public site. Compressed corruption, byte
limits, delayed DNS/policy races, and renderer late-result cases are focused fixtures. They do not
establish every website/network configuration, remote-host UI behavior, or a signed release build.
