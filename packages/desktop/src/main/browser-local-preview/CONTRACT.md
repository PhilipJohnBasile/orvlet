# Embedded browser signed local HTML preview

Serves local HTML files and their same-directory subresources inside the embedded browser partition under the signed `orvlet-local-preview:` custom protocol instead of raw `file://`.

- **Single owner:** Electron Main owns the ephemeral 256-bit HMAC-SHA256 signing key (`crypto.randomBytes(32)`, never written to disk), the active directory authorization registry (with TTL, LRU cap, and explicit revocation), and the embedded browser session protocol handler.
- **Per-origin isolation:** Each authorized directory gets its own 64-hex-character HMAC-SHA256 origin (`orvlet-local-preview://<hmac>/<encoded-root-url>/<segments...>`), preventing cross-directory reads via `fetch`, DOM access, or storage.
- **Handle-bound validation:** Every `GET`/`HEAD` request validates the HMAC token in constant time (`timingSafeEqual`), checks active non-expired registration, blocks dotfiles and secret paths (`/.env*`, `/.git/`, `/.ssh/`, `*.pem`, `*.key`, etc.), opens the file once with `O_RDONLY | O_NONBLOCK | O_NOFOLLOW`, verifies `realpath` containment, `(dev, ino)` equality between `lstat` and `fstat`, `isFile() && nlink === 1 && ino !== 0`, and enforces a strict response size cap.
- **HTTP semantics and hardening:** Supports `HEAD` and RFC 9110 single-range `Range` (`206` / `416`), emits `X-Content-Type-Options: nosniff`, `Cross-Origin-Resource-Policy: same-origin`, `Cache-Control: no-store`, and a restrictive sandbox `Content-Security-Policy` on SVG and non-HTML subresources.
- **Navigation policy:** Raw `file://` requests on the embedded browser session are rejected once installed; trusted host-window main frames authorize HTML navigations through Main with per-guest navigation generations so stale async I/O never overwrites newer navigations.

Spec: [browser-local-servers.md](../../../../../specs/browser-local-servers.md).
