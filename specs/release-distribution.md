# Zero-cost hosting and signed release distribution

## Goal

The orvlet.app website, signed desktop downloads, checksums, SBOM, release
provenance, release notes and the manual-update feed are served to anonymous
visitors at zero marginal hosting cost from officially supported free tiers,
while development stays in the private canonical repository
(`specs/public-export-pipeline.md`). Orvlet ships for Apple Silicon Macs
only (`darwin-arm64`); no other platform is staged or published.

This spec owns the staging tool, the anonymous post-publish verifier and the
publication runbook. It does not change update behavior
(`specs/manual-in-app-updates.md` stays the authority) and neither tool
publishes: every publishing step is an owner step. The verifier only reads
what is already public (anonymous `GET` requests) and is run by the owner.

## Hosting model

| What | Where | Why |
| --- | --- | --- |
| Website (`website/`, ~6 MB built) | Cloudflare Pages connected to the private canonical repository (`root: website`, build watch path `website/*`), custom domain `orvlet.app` | Keeps the website source private inside the canonical repository while serving `website/dist/` (with `public/_headers`) over HTTPS on `.app` at zero marginal cost; watch path `website/*` ensures Cloudflare deploys only when files under `website/` change. |
| Binaries, `SHA256SUMS`, `sbom.cdx.json`, `release-provenance.json`, `orvlet-release-feed.json` (+ `.sig`), notes | GitHub Releases on the public `PhilipJohnBasile/orvlet` repository | Single public home for source, issues, pull requests, and anonymous signed downloads (GitHub stores release assets outside git history). Each file must be under 2 GiB, at most 1,000 assets per release, no stated total-size or bandwidth limit. The measured 2026.10.17.1 DMG is 467,151,774 bytes. Downloads are served over HTTPS; resumable (HTTP range) transfers are expected from GitHub's file servers and must be confirmed at setup. |
| Update feed URL | `https://github.com/<releases repo>/releases/latest/download/orvlet-release-feed.json` | GitHub's `latest/download` redirect to its HTTPS file servers is a trusted redirect under `specs/manual-in-app-updates.md`; integrity comes from the Ed25519 feed signature and the signed per-asset SHA-256 and size, never from the host. |

Limits above were checked against GitHub's documentation on 2026-10-19 and
must be re-read by the owner at setup time; they are not guarantees.

Named fallbacks, chosen before any quota is reached:

- Website: the same `dist/` deploys unchanged to Cloudflare Pages (the
  export already carries `_headers`) or Netlify/Vercel (`vercel.json`). Move
  when Pages bandwidth approaches the soft limit in two consecutive months.
- Binaries: if GitHub Releases is unavailable or a limit changes, mirror the
  same staged files to a public object-storage bucket on a free tier (for
  example Cloudflare R2) and publish a feed whose asset URLs point there:
  `pnpm release:stage … --asset-base-url https://<mirror host>/<prefix>/`
  writes exactly that feed (see "Staging tool"). Because the feed is signed
  and every asset is checksum-verified, a mirror cannot alter what users
  install. The feed itself can stay on GitHub Releases (small files) while
  the binaries come from the mirror; moving the feed URL itself requires a
  new app build (`OFFICIAL_RELEASE_FEED`).
- Binaries are never put on a Pages site (per-file and site-size limits) and
  GitHub Actions artifacts are build artifacts, not a distribution channel.

Not hosting costs, stated separately: the `orvlet.app` domain registration
(annual registrar fee) and the Apple Developer Program membership used for
Developer ID signing and notarization.

## Staging tool

`node scripts/release-stage.mjs` (`pnpm release:stage`) prepares one release
in a local directory outside the repository. Local only: no network, no
upload, no tag, no push, no notarization.

```sh
node scripts/release-stage.mjs --dmg <Orvlet.dmg> [--zip <Orvlet.zip>] --out <dir> \
  [--feed-key <release-feed-private.pem>] [--previous-feed <orvlet-release-feed.json>] \
  [--notes <notes.md>] [--releases-repo <owner/name>] [--asset-base-url <https://…/>] \
  [--published-at <ISO-8601>] [--require-notarized] [--allow-review-required] \
  [--allow-dirty] [--skip-license-check]
```

- Identity: the version is the root `package.json` `orvletReleaseVersion`
  resolved by `scripts/release-version.mjs`; the tag is `v<version>`; asset
  names are `Orvlet-<version>-darwin-arm64.dmg|zip`. The source commit is the
  checkout's `HEAD`. Run the stage in the checkout that built the artifact;
  the tool records the commit but does not prove the artifact was built from
  it.
- Asset URLs: by default each asset URL is
  `https://github.com/<releases repo>/releases/download/<tag>/<asset name>`
  (channel `github-releases`). With `--asset-base-url <base>` (channel
  `mirror`, the named binary fallback) each asset URL is
  `<base>/<tag>/<asset name>`, so every release has its own immutable
  directory on the mirror. The base must be an absolute `https://` URL with
  no user name, password, query or fragment, at most 1,024 characters; plain
  http (even to this Mac), other schemes and malformed values are refused
  (exit 1, nothing staged). A trailing `/` is optional. Everything else is
  identical: the same asset bytes, names, feed format, signature, SBOM,
  provenance and `SHA256SUMS`. The channel and base are recorded in the
  provenance (`distribution`), and `OWNER-STEPS.md` lists the mirror upload
  before the feed publication.
- Gates (each refusal exits 1 and leaves no output directory):
  - the working tree is clean (or `--allow-dirty`, recorded as `dirty: true`);
  - `node scripts/licenses.mjs check --strict` passes by default (license
    allowlist, `THIRD-PARTY-NOTICES.md` freshness, zero
    `third-party/inventory.json` input hash drift, and zero unresolved
    `reviewRequired` records); when `--allow-review-required` is passed,
    `node scripts/licenses.mjs check` still runs and fails on allowlist
    violations or inventory/notice hash drift; `--skip-license-check` is
    recorded as `skipped`;
  - no third-party inventory record still needs review, or
    `--allow-review-required`, which records every unresolved id in the
    provenance and SBOM entries;
  - each asset is a regular, non-empty file (not a link) under 2 GiB; a DMG
    must end with a UDIF `koly` trailer and a ZIP must start with `PK\3\4`;
  - `--require-notarized`: `xcrun stapler validate` and
    `codesign --verify --strict` both pass on the DMG; the Team Identifier
    and Authority are recorded;
  - a reused version in `--previous-feed`, a feed over 200 releases or
    256 KiB, notes over 20,000 characters, a non-Ed25519 feed key, an output
    directory inside the repository or not empty;
  - when `--feed-key` is supplied for the default official releases repository,
    its derived public key must match `OFFICIAL_RELEASE_FEED.publicKey` in
    `packages/shared/src/release-feed.ts` (fail closed if empty or mismatched);
    `release-sign-and-stage` also checks clean working-tree status up front
    before invoking `codesign` or `xcrun notarytool`.
- Output: the renamed assets; `orvlet-release-feed.json` (new entry first,
  previous history kept) and, with `--feed-key`, its `.sig` (Ed25519 over the
  exact bytes, the format `scripts/release-feed.mjs sign` writes and the app
  verifies); `sbom.cdx.json` (`scripts/generate-sbom.mjs`);
  `RELEASE-NOTES.md`; `release-provenance.json` (version, tag, source commit
  and dirty flag, Apache-2.0 and the ZCode derivation statement, asset names,
  sizes, SHA-256 and URLs, `distribution` with the channel
  (`github-releases` or `mirror`) and the asset base URL (`null` for GitHub
  Releases), feed hash, signed flag and, when signed, the base64 public key
  that verifies it, SBOM hash, component count and unresolved review ids,
  license-gate result, SHA-256 of `LICENSE`, `NOTICE.md`,
  `THIRD-PARTY-NOTICES.md` and `TRADEMARK.md`, notarization result or "not
  verified"); `SHA256SUMS` over every published file; and `OWNER-STEPS.md`
  with the exact remaining commands: for a mirror stage, uploading every
  staged file to `<base>/<tag>/` first; the single `gh release create`
  publish command; and the anonymous verification command
  (`pnpm release:verify-public`, below) with the feed URL and, when signed,
  the public key filled in. The tool never runs those commands.

## Anonymous post-publish verification

`scripts/release-verify-public.mjs` (`pnpm release:verify-public`) checks a
published release the way an anonymous visitor reaches it. It is read-only:
it only sends `GET` requests, uploads and publishes nothing, writes only its
receipt, and never retries.

```sh
pnpm release:verify-public --feed-url <url> --public-key <base64> \
  [--sums-url <url>] [--version <version>] [--trust-host <host>]… \
  [--website-url <https://…>] [--require-website-headers] \
  [--receipt <file.json>] [--timeout-seconds <n>] \
  [--map-origin <https://host>=<http://127.0.0.1:port>]…
```

It runs under `tsx` (the package script does this) because it imports the
app's own `verifyReleaseFeedSignature` and `releaseFeedSchema` from
`packages/shared`; under plain `node` it exits 2 with that instruction.

- Anonymous: each request is a plain `GET` with only a `User-Agent`
  (`orvlet-release-verify-public/1`) and, for range checks, a `Range`
  header. It never sends `Authorization`, `Cookie` or
  `Proxy-Authorization`, reads no token from the environment, refuses URLs
  that carry a user name or password, and keeps no cookies (Node's `fetch`
  has no cookie jar). The receipt lists the header names sent.
- Addresses: the feed, signature and `SHA256SUMS` URLs must be `https://`
  (plain http only to this Mac, for local fixtures), like the app's
  `isAllowedReleaseUrl`.
- Redirects: followed by hand, at most 5 per request, never from https down
  to http, and only to the host of the URL being fetched, GitHub's release
  hosts (`github.com`, `objects.githubusercontent.com`,
  `release-assets.githubusercontent.com`) or a host named with
  `--trust-host` (for a mirror's CDN). Any other target is refused before it
  is requested, and the check fails.
- Feed: `<feed-url>` and `<feed-url>.sig` are fetched; the signature over the
  exact bytes must verify with `--public-key` through the app's
  `verifyReleaseFeedSignature`, and the bytes must parse with the app's
  `releaseFeedSchema`. Otherwise nothing in the feed is used and no asset is
  checked. The release checked is the newest one in the feed, or
  `--version`.
- Checksums: `SHA256SUMS` is fetched from `--sums-url`, by default the
  `SHA256SUMS` file next to the feed URL. It must list the feed file, its
  `.sig` and every asset of the release, each with the SHA-256 of the bytes
  fetched (and, for assets, the signed feed's hash).
- Every asset of the release: `200`; the body length equals the signed size
  (and `Content-Length` when sent); the SHA-256 equals the signed feed and
  `SHA256SUMS`. Then one `Range` request for a window in the middle of the
  file must answer `206` with `Content-Range: bytes <a>-<b>/<size>` and
  exactly those bytes of the verified download, and `Accept-Ranges: bytes`
  must appear on the full or the partial response: resumable delivery.
- Every other file in `SHA256SUMS` (provenance, SBOM, notes) is fetched next
  to `SHA256SUMS`: `200` and the listed SHA-256. `release-provenance.json`,
  when listed, must name the checked version and the same asset hashes.
- Website (`--website-url`, optional): an https `GET` (redirects only within
  that host or its `www.` name) must answer `200` over HTTPS; HSTS is
  satisfied by a `Strict-Transport-Security` header with `max-age` of at
  least one year or by a host under an HSTS-preloaded top-level domain
  (`.app`, `.dev`, `.page`), and the receipt says which. The security headers
  declared for `/*` in `website/public/_headers` are listed as present or
  missing; missing ones are warnings, because GitHub Pages does not apply
  `_headers`, and failures with `--require-website-headers` (the Cloudflare
  Pages or Netlify fallback applies them).
- Receipt: JSON at `--receipt` (default `release-verify-public-receipt.json`
  in the current directory) with the tool version, start and end times, the
  feed URL and key, scope, every request (URL, redirect hops, status, header
  names sent), each check, failures, warnings and `result` (`pass` or
  `fail`). Exit 0 when every check passed, 1 when one failed, 2 for usage
  errors.
- Local fixtures: `--map-origin https://<host>=http://127.0.0.1:<port>` sends
  requests for that https origin to a loopback address instead (only
  loopback http targets are accepted). Trust decisions, the receipt URLs and
  the checks still use the original URL. Any mapping makes the receipt's
  `scope` `local-fixture`; only `scope: "public"` with no mapping is
  evidence about a published release.

## Sign, notarize, and stage wrapper (`scripts/release-sign-and-stage.mjs`)

`node scripts/release-sign-and-stage.mjs` (`pnpm release:sign-and-stage`) composes the owner's
macOS DMG signing, Apple notarization, stapling, verification, and `scripts/release-stage.mjs`
staging into a single fail-closed command:

```sh
node scripts/release-sign-and-stage.mjs --dmg <Orvlet.dmg> [--zip <Orvlet.zip>] --out <dir> \
  --notary-profile <keychain-profile> --feed-key <release-feed-private.pem> \
  [--identity "<Developer ID Application: ...>"] [--previous-feed <orvlet-release-feed.json>] \
  [--notes <notes.md>] [--releases-repo <owner/name>] [--asset-base-url <https://…/>] \
  [--app <Orvlet.app>] [--skip-notarize] [--dry-run]
```

- Fails closed before modifying any artifact or contacting Apple: validates the UDIF `.dmg` (and
  optional `.zip`), ensures `--out` is outside the repository and absent/empty, verifies the
  Ed25519 `--feed-key` is a regular file not readable by group or other (`(mode & 0o077) === 0`),
  validates `--releases-repo` (`PhilipJohnBasile/orvlet` by default), and resolves
  the `Developer ID Application` signing identity (auto-selecting only when exactly one valid
  identity is present in Keychain; failing closed on zero or multiple unless `--identity` is
  supplied).
- `--dry-run` validates all inputs and prints the exact command sequence (`codesign`, `xcrun
  notarytool submit --wait`, `xcrun stapler staple`, `xcrun stapler validate`, `codesign --verify
  --strict`, optional `doctor-macos-release-app.sh`, and `stageRelease` with `--require-notarized`)
  without executing signing, notarization, or staging.
- Never uploads, never runs `gh release create`, never pushes, and never alters the repository.

## Owner runbook

One-time setup (owner only; none of this is run by any agent):

1. Website hosting (private canonical repository): keep `website/` inside the
   private canonical repository and connect Cloudflare Pages (`project: orvlet`,
   custom domain `orvlet.app`, root directory `website`, build command
   `node scripts/build.mjs`, output directory `dist`). Configure Cloudflare
   Pages **Build watch paths** with include path `website/*` so deploys run only
   when files under `website/` change.
2. Domain: keep `orvlet.app` routed through Cloudflare Pages with HTTPS enforced
   and the security headers from `website/public/_headers` active.
3. Public source & releases repository: publish sanitized source via
   `pnpm sync:public --target source` to `PhilipJohnBasile/orvlet`, and publish
   official signed releases on GitHub Releases in the same
   `PhilipJohnBasile/orvlet` repository.
4. Reuse the stable Ed25519 signing key for each update. It is separate from the Developer ID
   certificate. Keep the private key and its protected backup outside the repository and all
   release outputs. The public half in `packages/shared/src/release-feed.ts` is the key used by
   installed clients. Replacing it requires a migration for those clients. Only a new independent
   distribution should run `node scripts/release-feed.mjs keygen <offline dir>` and configure its
   own URL and public key in `OFFICIAL_RELEASE_FEED` before building.

Per release:

1. Build the Developer ID signed app and DMG; sign the DMG, notarize and
   staple it (`codesign --timestamp`, `xcrun notarytool submit --wait`,
   `xcrun stapler staple`).
2. Fetch the previous public feed (`curl -fL -o previous-feed.json
   https://github.com/PhilipJohnBasile/orvlet/releases/latest/download/orvlet-release-feed.json`;
   skip for the first release).
3. `pnpm release:stage --dmg <dmg> --out <dir> --feed-key <pem>
   --previous-feed previous-feed.json --require-notarized`.
   Stage from the public checkout at the commit the app was built from, so the
   provenance names a source commit anyone can open. Before publishing, run
   `tests/fixtures/packaged-update-install.mjs` with an older packaged app and the
   stage: the older app must find, verify, download and install the release.
4. Run the single `gh release create …` command printed in
   `<dir>/OWNER-STEPS.md`.
5. Verify anonymously from a signed-out machine (no `gh` login, no browser
   cookies are involved): run the `pnpm release:verify-public …` command
   printed in `<dir>/OWNER-STEPS.md` (add `--website-url https://orvlet.app/`
   once the site is live) and keep the receipt with the release records. It
   must report `result: "pass"` and `scope: "public"`. Then copy the version,
   size, SHA-256 and source commit into `website/src/data/release.json`; pushing
   that change deploys the website.

Per release on the binary mirror (the named fallback):

1. Stage with the mirror base: `pnpm release:stage --dmg <dmg> --out <dir>
   --feed-key <pem> --previous-feed previous-feed.json --require-notarized
   --asset-base-url https://<mirror host>/<prefix>/`.
2. Upload every staged file except `OWNER-STEPS.md` to
   `https://<mirror host>/<prefix>/<tag>/` with public read access, using the
   storage provider's own tool, and confirm the bucket serves HTTPS with
   range requests. Never overwrite an earlier tag's directory.
3. Publish the feed where this build reads it: while `OFFICIAL_RELEASE_FEED`
   is the GitHub `latest/download` URL, run the printed `gh release create`
   command (the release may omit the binaries; the feed sends clients to the
   mirror). Only a build whose `OFFICIAL_RELEASE_FEED` names a mirror URL
   reads the feed from the mirror; that is a reviewed code change and a new
   build.
4. Verify with the printed `pnpm release:verify-public` command; add
   `--trust-host <host>` only for a CDN host the mirror itself redirects to.

## Verification

- `pnpm exec tsx --test tests/release-stage.test.ts`: canonical names; the
  staged feed parses with the app's `releaseFeedSchema` and its signature
  verifies with the app's `verifyReleaseFeedSignature` (and fails after a
  one-byte change); `SHA256SUMS` matches every file; provenance carries the
  commit, notice hashes, SBOM hash and unresolved review ids; unsigned stages
  say so; feed history merge and reuse refusal; every refusal leaves no
  output; strict license-gate execution and inventory hash-drift refusal
  leaving nothing staged; notarization recorded when verified; CLI exit codes 2 and 1; a
  mirror stage writes `<base>/<tag>/<asset>` URLs that the app's schema and
  verifier accept, with the same asset hashes, `SHA256SUMS` and the base in
  provenance, and non-https bases are refused with nothing staged.
- `pnpm exec tsx --test tests/release-verify-public.test.ts`: against
  loopback fixture servers that serve a real `stageRelease` output signed
  with a throwaway key through GitHub-shaped redirects (`latest/download` →
  `releases/download/<tag>` → `objects.githubusercontent.com`, mapped to
  loopback): a pass; one tampered asset byte; a tampered feed byte; a host
  that ignores `Range`; a redirect to an untrusted host (refused before it is
  requested); a mirror stage; no request carries `Authorization` or
  `Cookie`; the website check; CLI exit codes 0, 1, 2 and the receipt.
- `pnpm exec tsx --test tests/release-update-client-staged-feed.test.ts`: the
  desktop update client (`createDesktopUpdates`) configured only through
  `ORVLET_UPDATE_FEED_URL` / `ORVLET_UPDATE_PUBLIC_KEY` with real HTTP to a
  loopback fixture accepts a `stageRelease` feed signed with a throwaway key,
  downloads and verifies its asset, and rejects the feed after a one-byte
  change.
- A real stage of a locally built DMG with the license gate on (evidence
  under the row 1605 receipt), and the verifier run against that stage on a
  loopback fixture (`scope: "local-fixture"`).
- Not verifiable without the owner: notarization of a public build, the
  public repositories, Pages, DNS and HTTPS on `orvlet.app`, and an anonymous
  download of a published release (`scope: "public"`).
