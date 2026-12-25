# Media URL fetch guard (row 2414)

An image, audio or video URL supplied by a model or the user is fetched only through
`fetchMediaUrlGuarded` (`packages/desktop/src/main/mediaFetch/mediaUrlGuard.ts`).

- Only http and https, no embedded credentials.
- The hostname is resolved and every returned address must be public unicast
  (`isPublicUnicastAddress`): loopback, private, carrier-grade NAT (100.64/10), link-local,
  unique-local, zero-network (0/8), multicast and reserved ranges are refused. A mixed answer is refused.
- Redirects are followed manually (at most 5); each hop re-runs the full check before any request is sent.
- The caller connects to the validated address (`fetchHop(url, address)`) to avoid rebinding.

## Where it is wired

An approved remote Markdown image (a conversation image the user chose to **Load**, or a remote image in a Markdown file opened in
the preview pane) is no longer loaded by the renderer's own `<img src>`. When the desktop platform offers `fetchMediaUrl`, the renderer
asks Main (`orvlet:media-url-fetch`, `mediaFetch.ts`), which runs `fetchMediaUrlGuarded` with a pinned-address request (`Host` and TLS name
stay the URL's, no referrer, 15 second limit), accepts only `image/*`, `audio/*` and `video/*` responses of at most 10 MB, and returns a
data URL. A refusal shows "Remote image from <host> was not loaded: <reason>" (private or local address, too many redirects, host not
found, not a media file, larger than 10 MB, invalid address). The restricted profile check runs first, as before. Nothing is fetched
before the user approves, so the click-to-load rule is unchanged.

Verification: `tests/media-url-guard-row2414.test.ts` (the guard), `tests/media-fetch-row2414.test.ts` (the wired fetch: public image
returned as a data URL, private/loopback/CGNAT/zero-network refused before any request, a redirect into a private address refused on that
hop, a mixed DNS answer refused, non-media and oversize refused) and `tests/fixtures/media-url-guard-real-app.row2414.mjs` (real app: an approved image
on a loopback address is refused and the server sees no request). Not run: a public image loading through Main in the real app (needs
network access and a real public host), and audio or video elements (no UI fetches them through this path yet).
