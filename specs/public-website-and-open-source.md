# Public website and open-source export

## Purpose

`orvlet.app` is the public product and documentation website for Orvlet. Its source
lives in `website/` inside the private canonical monorepo and deploys directly to
`orvlet.app` via Cloudflare Pages (configured with build watch path `website/*` so
deploys trigger only on website changes). `website/` stays private and is excluded
from the public `PhilipJohnBasile/orvlet` application source repository. This
specification defines what may cross the public/private boundary, how the site is
built, and what it must never do.

Read `AGENTS.md`, `DESIGN.md`, `CONTEXT.md`, `specs/standalone-desktop.md` and
`SECURITY.md` before changing website copy that describes product behavior.
Product claims on the site must match the checked-out code and specs; when a
capability is partial or unverified, the site says so.

## Ownership and scope

- The `website/` package owns only public marketing and documentation content:
  HTML page bodies, one shared stylesheet, one small script, brand assets
  derived from the shipped icon, and its build/check/serve tooling.
- The website does not own application state, does not import application
  packages, and is not part of the app build. `packages/web` remains the
  optional self-hosted app client and is unrelated to `website/`.
- The static site in `website/dist/` needs no server-side code, database or accounts.
  [Contact](website-contact.md) prepares a message in the visitor’s email app.
- Every source file in `website/` and this spec stays under the repository
  400-line file limit (`architecture-policy.yaml`).

## Public/private export boundary

The current monorepo stays the private canonical development repository until
the owner decides otherwise. Public releases are exports, not a mirror:

- **Public (may be exported to `orvlet`):** application source released under Apache-2.0,
  `LICENSE`, `NOTICE.md`, `THIRD-PARTY-NOTICES.md`, and public specs and docs the
  owner approves. Exports use fresh history with no private commit messages, authors
  beyond what the license requires, or embedded secrets.
- **Private website (`website/`, stays in the private canonical repository):** the
  `website/` package builds to plain static files in `website/dist/` for Cloudflare
  Pages (`orvlet.app`, watching only `website/*`), passes the same sanitization and
  boundary checks, and is excluded from the public `orvlet` source repository.
- **Private (never exported to the website or a public repo):** internal
  notes, the parity ledger (`docs/orvlet-parity-ledger.html`), verification
  receipts under `docs/parity-workstreams/receipts/`, research notes, private
  screenshots, fixture data containing user content, and any document the owner
  marked secret. The website must not copy, link or screenshot private evidence. The owner
  authorizes high-level feature and roadmap summaries derived from current
  status, reconciled with specs and source. The website never publishes ledger
  text, counts, row IDs, receipts, research, private URLs or test data.
- **Public contributor work (source repository only):** contributors find work as
  GitHub issues on a project board, the usual GitHub way. The issues are generated
  from a reviewed snapshot of the ledger's current state (area, feature, acceptance
  criterion, status, size), which the source export also carries. Rows that fail the
  withholding rules keep only their number and status and get no issue. History,
  evidence, notes and receipts stay private. `specs/public-export-pipeline.md`
  defines it; the owner reviews the snapshot and the issue plan before any export is
  pushed or any issue is written to a public repository.
- The website therefore uses an original CSS product mock, not captured app
  screenshots, receipts or fixture data.
- Editorial photography and type may cross the boundary only as downloaded,
  license-clean files committed under `website/src/assets/` and served from
  the site's own origin: Unsplash-license photographs (photographer credited
  on the page and in the footer colophon) and SIL OFL fonts (license texts
  shipped beside the font files). Nothing is hot-linked; provenance for every
  such asset is recorded where it is credited. Photographs are JPEG, resized
  to at most 2000 px wide (portrait figures 1300 px) at quality around 72, and
  keep the site's desaturated night-sky and instrument mood; the footer
  colophon lists every photographer.
- The public source repository is `https://github.com/PhilipJohnBasile/orvlet`.
  The site links it, its issues and its releases as ordinary links that the build
  never fetches. The site never names or links the private canonical repository.

## Honesty and release claims

- Orvlet is a public preview: a signed, notarized app and the source it was built
  from. The site must not invent a release, version number, notarization result or
  benchmark that has not been verified.
- `website/src/data/release.json` is the only place the site records the current
  release (version, date, size, SHA-256, source commit). Copy the values from the
  staged release and publish the change only after `pnpm release:verify-public`
  passes for it. The build refuses unknown fields, and the check allows a binary
  link only when it is that release's disk image on the official repository.
- The download page states what is published, what is a local build and what is
  not offered. Local preview packages are ad-hoc signed and not notarized.
- Feature copy follows `README.md` and the specs: capabilities verified only
  by tests or fake services are labeled as such; macOS-only features are
  labeled macOS-only; nothing is claimed to work on Windows or Intel Macs.
- Orvlet ships for Apple Silicon Macs only. Built pages omit Linux, Ubuntu, `.deb` and
  `.AppImage`. The download page alone mentions Windows and Intel Mac as unavailable.
- The homepage names [Wisp Science Lab](https://wisp.science/) as Orvlet’s home. Model Lab
  links to its research and every footer links to the lab. The lab links to
  [Orvlet](https://orvlet.app/) and Model Lab. Preserve the Z.AI attribution and
  describe the absence of Z.AI endorsement specifically.

## Privacy: no hidden network or telemetry

The site follows the [desktop network policy](standalone-desktop.md).

- Cross-site links use plain HTTPS without tracking, embedding or prefetch.
- No analytics, telemetry, fingerprinting, advertising, crash upload, remote
  configuration, A/B testing or social embeds. No third-party scripts, fonts,
  images or APIs are loaded at runtime; every asset is served from the site's
  own origin so the built pages work fully offline after first load.
- No cookies are set. The only client-side storage is the visitor's explicit
  light/dark theme choice in `localStorage`; it never leaves the browser and
  the site works with storage disabled.
- Contact never submits to a server or saves a draft. Visitors send from their email app.
  Keep security reports on the private channel in `SECURITY.md`.
- The build performs no network access. Dependencies are zero: build, check
  and serve run on the Node.js standard library only (Node 26.12.0 or later,
  the repository pin), so `pnpm install` is not required for the website.

## Licensing, trademark and provenance

- Orvlet source and the website package are licensed under the Apache
  License, Version 2.0. The full license text ships in `website/LICENSE` and
  on the open-source page. Apache-2.0 permits use, modification,
  redistribution and commercial use, including forks; the site states this
  plainly and does not add extra restrictions.
- Apache-2.0 does not grant trademark rights. “Orvlet”, the Orvlet name and
  the orbit-mark logo identify the official project. Forks and redistributions
  must not present themselves as official Orvlet, must keep required notices,
  and should use their own name and branding. Official builds are
  distinguished by the project's signed releases and published provenance
  (source commit, checksums and signatures).
- Provenance is preserved: Orvlet began as a fork of ZCode (Copyright 2026
  Z.AI Co., Ltd, Apache-2.0) and the Orvlet Engine includes Swift and C++ source
  authored by Philip John Basile (from an earlier project of his) and
  contributed directly to Orvlet under Apache-2.0. `website/NOTICE` repeats the
  required notices. Third-party components keep their own notices; the site
  links the open-source page to that statement instead of duplicating the full
  `THIRD-PARTY-NOTICES.md`.

## Site structure

The site is a product site plus docs. Required pages, each reachable from the
header or footer without JavaScript:

| Path | Contents |
| --- | --- |
| `/` | Home: what Orvlet is, local-first principles, workbench and Model Lab overview, open-model direction, capabilities index, honest preview status. |
| `/product/` | Product and workbench: agent, editor, terminal, browser, approvals, area index, scoped catalog. |
| `/model-lab/` | Model Lab: Orvlet Engine, model library, providers, local runtimes. |
| `/plugins/` | Plugins, extensions and themes: sources, MCP, skills, color themes. |
| `/docs/getting-started/` | Docs: requirements, build from source, configure a model, CLI. |
| `/contact/` | Philip’s email, local email draft form and copy option. |
| `/security/` | Security and privacy: approvals, sandbox, credentials, network policy. |
| `/open-source/` | Open source and license: Apache-2.0, trademark, provenance, the public repository. |
| `/download/` | The current signed release with its checksum, how updates work, and what is not offered. |
| `/changelog/` | Changelog and roadmap: public summary of waves and next steps. |
| `/open-models/` | Open models at home: dated, sourced 2026 open-weight advances, Hugging Face and ModelScope, a memory-tier guide consistent with the library's fit rule. |
| `/features/agents/` | Agents and automation: Dots, subagents, workflows, schedules, loops, multi-model review. |
| `/features/browser-and-computer/` | Browser use, computer use and Mac context tools. |
| `/features/documents/` | Documents, knowledge collections, research, data and everyday workspaces. |
| `/features/studio/` | Voice, images, music, audio, video and design. |
| `/features/connected/` | Remote workspaces, phone remote control, sharing and integrations. |
| `/model-lab/engine/` | Orvlet Engine: speed, memory, APIs, multi-Mac sharing, instruments. |
| `/model-lab/training/` | Training, datasets and evaluation. |
| `/404.html` | Not-found page. |

Feature copy is a manually reviewed public summary, owned by
`website/scripts/features-data.mjs`. The build reads no private repository data:
it renders only this allowlisted catalog, making an exported website independently
buildable. The private source/status mapping under
`docs/parity-workstreams/receipts/website-refresh-20261117/` records the frozen
baseline plus all version changes and the source/spec scope used for each claim.
Never automatically sanitize or publish raw ledger rows. Never merge different
acceptance scopes into one available claim.

- **Available in preview** means the specific described behavior is implemented;
  it does not imply a signed release or universal provider/model qualification.
- **Experimental** covers implemented portions whose broader runtime acceptance
  remains incomplete. State the remaining limit beside the feature.
- **Planned** describes future or access-dependent work with no release date or
  delivery promise. Avoid “coming soon”.
- Do not publish feature totals, internal status totals, model speed figures or
  synthetic test content. Model discovery and memory fit do not prove execution.
- Pages explain the workbench with editorial prose and credited local
  photography, not diagram illustrations or real screenshots. Hand-written
  feature, product, Model Lab and roadmap pages keep their narrative and place
  the reviewed catalog below it (`{{<area>-features}}`); a narrative never
  states a capability more broadly than its catalog entry. Test captures are
  excluded from the build artifact, even if already present in source history.
- Home, product, feature-area pages, Model Lab, getting-started, download and
  roadmap must use these same availability meanings. The public site remains
  an Apple Silicon Mac preview, irrespective of other development targets.
- Third-party facts on `/open-models/` cite primary sources and distinguish model
  research from Orvlet runtime support; no blanket family support is implied.

Production deployment uses only the validated clean `website/dist/` artifact,
to the verified existing host for `orvlet.app`. Never infer a host from generic
CNAME/header files, create a replacement project, change DNS, export monorepo
history or push shared main. Retain target identity, deployment ID, artifact
hashes and live page/asset/header verification in the private deployment receipt.
The build fingerprints stylesheet/script filenames so existing browser caches cannot
retain an older layout after deployment. Responses carry Cache-Control no-transform
to keep the CDN from injecting scripts or changing the validated bytes; this does
not disable server-side traffic protection. Host-injected analytics must be absent; if access prevents that,
report the exact blocker rather than claiming the no-telemetry live gate passed.

Navigation, header and footer come from one layout template
(`website/src/layout.html`); page bodies in `website/src/pages/` own only their
own content. The top nav always shows where the visitor is: the build marks
the page's own link (`aria-current="page"`) or, for a page whose front matter
names a `section`, that section's link (`aria-current="true"`; `/features/*`
belongs to Product, `/model-lab/engine/` and `/model-lab/training/` to Model
Lab). Feature-area pages also include the shared area strip
(`website/src/partials/area-nav.html`, inserted at build time where a page
writes `{{area-nav}}`) with the current area marked. Below 1180 px the top nav
collapses behind the Menu button so it never wraps or overlaps the brand.
Because the header is sticky, the open menu is capped at the viewport height
below the header and scrolls inside itself, so every item stays reachable on a
landscape phone. The root `scroll-padding-top` keeps in-page anchor targets
and keyboard focus clear of the sticky header. One owner, one path: copy shared by pages lives in the layout or
is deliberately restated, never fetched at runtime.

## Build, check and serve

Commands run from `website/` with no install step:

- `node scripts/build.mjs` (or `npm run build` / `pnpm build`) renders every
  page through the layout, copies styles, script and assets, and writes
  `dist/`. The build is deployment-agnostic: relative-free absolute paths,
  `CNAME` for `orvlet.app`, `robots.txt`, `sitemap.xml`, `.well-known/security.txt`,
  `_headers` (Netlify/Cloudflare Pages style) and `vercel.json` carry the same
  security headers so the same `dist/` works on GitHub Pages, Netlify, Vercel,
  Cloudflare Pages or any plain file server.
- `node scripts/check.mjs` (or `npm run check`) fails on missing pages, broken
  internal links, missing or tracked Wisp links, external assets, missing titles/descriptions,
  files over 400 lines, private-boundary strings (ledger, receipts,
  private repository named, download links other than the recorded release),
  unsupported-platform copy (see "Honesty and release claims"), inline
  `style="…"` attributes (the site's CSP, `style-src 'self'`, blocks them, so
  they would silently not apply; spacing lives in `styles.css` classes), a
  top-nav link to the page's own path without `aria-current="page"` (the
  Download call-to-action included; extra classes on a nav link are kept), or any
  problem from the accessibility audit below.
- `node scripts/a11y.mjs` (or `npm run a11y`; also run by `check.mjs`) is a
  static, browser-free audit of every built page: `lang="en"`, a zoomable
  viewport, exactly one `<h1>`, no skipped heading level, `alt` on every
  image, `aria-label` on every `role="img"`, an accessible name on every link
  and button, no positive `tabindex`, unique ids, in-page `#` links and
  `aria-controls`/`aria-labelledby`/`aria-describedby`/`for` references that
  resolve, one `<main>`, labeled `<nav>` landmarks, the skip link to
  `#main`, and header cells in data tables. It also computes WCAG contrast
  for the stylesheet's body-text token pairs (ink, subtle, faint, link,
  primary, signal, warn, ok and mock text on their backgrounds) in the light
  and dark token sets, failing anything under 4.5:1, and fails if dark is
  tied to `prefers-color-scheme` (light is the default theme). It is
  a token-level and markup-level gate, not a substitute for a manual
  screen-reader pass.
- Footer and open-source links point at `/LICENSE.txt` and `/NOTICE.txt`,
  copies the build writes next to `LICENSE` and `NOTICE`, so every static
  host serves them as plain text.
- `node scripts/serve.mjs` (or `npm start`) serves `dist/` on
  `http://127.0.0.1:4173` for local preview after a build. It binds loopback
  only and sets the same security headers as production config.

### Real-browser audit (local, optional)

`node scripts/browser-audit.mjs --phone-out <dir> --ax-out <dir>` (or
`npm run browser-audit -- …`) checks the built pages in a real Chrome. It is a
local tool, not part of `check.mjs`, because it needs a browser installed:

- It uses the Chrome at `CHROME_PATH` or the default macOS location, headless,
  over a DevTools pipe (no debugging port), with a throwaway profile, mock
  keychain, and no extensions, sync, first-run UI or background networking.
  It starts `serve.mjs` on a loopback port for the duration of the run and stops
  the server and the browser (whole process groups) before it exits. It needs no
  install step and uses only the Node standard library.
- Every request a page makes must stay on the preview origin (`data:` allowed).
  CSP violations, script exceptions, console errors and failed loads are failures.
- Phone pass (`--phone-out`): at 375×812 and 390×844 with mobile emulation
  (viewport meta honored, touch enabled), every page must have
  `documentElement.scrollWidth <= innerWidth`. No element box or text line may
  extend past the viewport unless an ancestor clips or scrolls it horizontally.
  The area strip, the footer and its giant word must fit. Every image must load
  and keep its aspect ratio (box ratio within 2% of the natural ratio unless
  `object-fit` is `cover` or `contain`). The Menu button must open the collapsed
  nav (`aria-expanded="true"`, every item visible inside the viewport) and close
  it again. The pass also checks the open menu at a landscape phone size
  (844×390) and requires every item to be reachable. It writes
  `phone-width.json`, one full-page JPEG per page and size, and open-menu
  captures of the home page at each size.
- Structure pass (`--ax-out`): at 1440×900 it dumps Chrome's accessibility tree
  for each page as an indented outline (landmarks, headings, links, buttons,
  images, lists, tables) and checks it. There must be one banner, one main and
  one contentinfo landmark. Every navigation landmark needs a unique name. There
  is one level-1 heading and no skipped levels. Every link and button needs a
  name. Every image with alt text must be in the tree and have a photographer
  credit on the page and in the footer colophon; `alt=""` images must stay out
  of the tree. The nav must carry the `aria-current` value the build assigns.
  Every in-page `#` link in `main` (other than the skip target) must bring its
  target into view below the sticky header.
  With Tab-key events it checks that the first Tab focuses a visible skip link,
  that Enter on the skip link moves the next Tab into `main`, and that a full
  Tab cycle visits the tabbable elements in DOM order (keyboard-focusable
  scroll containers included). Each focus stop needs a visible focus outline,
  must be on screen, and must not be hidden by the sticky header (WCAG 2.4.11;
  a partial overlap is reported as a warning). The keyboard checks run with
  reduced motion emulated, so smooth scrolling does not move a stop while it is
  measured. At 375 px,
  Enter on the focused Menu button must open the nav, and the next Tab must
  reach its first link. It writes `ax-audit.json` and one `ax/<page>.txt`
  outline per page.
- The audit is mechanical evidence only. It never replaces the owner's visual
  review on a phone or the manual VoiceOver pass. Its outlines are the checklist
  for that pass.

Security headers for static hosting (mirrored in `_headers`, `vercel.json` and
the dev server): `Content-Security-Policy: default-src 'self'` with no remote
origins, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`,
`Permissions-Policy` denying camera, microphone and geolocation,
`X-Frame-Options: DENY`, and `Strict-Transport-Security` for HTTPS hosts.
Hosts that cannot set headers still serve correct content; the CSP is also
repeated as a `<meta>` fallback where header-only directives allow it.

## Design

The current visual direction is a deep-space observatory: 2001-era cinematic
minimalism with the precision of scientific instrumentation. It is built from
four exact anchor colors: Void Black `#050608`, Station White `#F2F1ED`,
Orbital Silver `#747D89`, and HAL Red `#E02638`. Those anchors are exposed as
semantic tokens in one CSS file; intermediate surfaces and text tones may
only be quiet tints or shades of the same four colors where depth and WCAG
AA contrast require them (HAL Red text uses the `#FF5265` tint on dark
surfaces and the `#B5172A` shade on light ones). Light mode is a Station
White control room with Void Black type; dark mode reverses the same
anchors. HAL Red is a signal, not a general accent: reserve it for the
preview/status dot, telemetry LEDs, section ticks, reticle marks, focus and
critical borders. Links remain ink-colored with an Orbital Silver underline
so red stays meaningful.

Type uses Jost (with Helvetica Neue and the system sans as fallbacks),
Newsreader italic for editorial accents, and JetBrains Mono for technical
labels, telemetry and code, all SIL OFL fonts self-hosted (subset) under
`website/src/assets/fonts/` with their license texts. No font is fetched
from a third party. The composition is a minimal fixed header with a filled
primary nav action; an observatory cover with a credited night-sky
photograph, a telescope reticle and a hairline telemetry strip; graticule
page heads or full-bleed photo-band heroes on subpages; ruled editorial
columns, numbered rows and instrument grids for the narrative; credited
photographs framed with corner brackets; and the scoped preview catalog
(`{{<area>-features}}`) below the narrative on every area page. There is no
diagram illustration of the product; the only drawn product views are small
HTML/CSS mocks that follow the site palette, never screenshots. Everything
follows the site's theme: light by default, dark only when the visitor picks
it with the theme toggle (the OS setting does not switch it); the shipped
orbit-mark icon (`packages/desktop/build/icon-source.svg`) remains the only
brand image. There is no scroll-triggered motion; pages are responsive,
keyboard navigable, respect `prefers-reduced-motion`, meet WCAG AA contrast
for text, and remain usable without JavaScript. The app's `text-ui-*` scale
governs application UI, not this standalone static site; the site keeps its
own type scale in one CSS file. Page content is unchanged by visual
redesigns: claims, status wording and links are edited only as content
changes, never as styling side effects.

## Failure semantics and non-goals

- A failed build or check writes nothing deployable and exits non-zero; a stale `dist/` is never presented as current.
- The site never gates content behind JavaScript, a cookie banner (it sets no cookies), a newsletter form or an account.
- Non-goals: hosting the app itself, a plugin marketplace, user accounts, comments, search indexing of private docs, and auto-generated API docs. Docs pages link concepts; the specs in the monorepo remain the authority until a public docs export is approved.

## Verification

- `cd website && node scripts/build.mjs && node scripts/check.mjs` passes.
- `node --test tests/website-a11y.test.mjs` covers every audit rule with a failing fixture, the contrast computation, a clean build-and-check of a temporary copy of the real site, and a poisoned copy (Linux copy, image without `alt`) that the check rejects.
- `node --test tests/website-browser-audit.test.mjs` covers the browser audit's pure analysis with passing and failing fixtures (overflow, aspect ratio, menu states, AX outline and landmarks, heading order, image credits, `aria-current`, anchors, Tab order, focus visibility), the DevTools pipe framing, and the inline-style check.
- On a machine with Chrome: `node scripts/browser-audit.mjs --phone-out … --ax-out …` passes. Run it through the shared machine lane where one exists.
- `pnpm architecture:check --changed` reports no new violations for the website change (the package is outside managed module roots; the global 400-line rule still applies and is also enforced by `check.mjs`).
- Manual: serve `dist/`, open every nav destination, toggle light/dark, resize to a narrow viewport, and confirm no network request leaves the origin (browser dev tools, Network panel).

## Licensing decision (2026-11-18): retain Apache-2.0

The owner's current decision is to keep Orvlet under Apache-2.0 (see `docs/legal/license-decision-20261118.md`). This supersedes the earlier proposed AGPL transition and associated dual-licensing structure; the historical AI council packet and its reviewed snapshots remain unchanged as evidence and are not an active transition plan.

The root license, package declarations, notices, existing file grants, public website wording and Apache-specific export guards continue to apply. Existing separate branding policy is retained; no custom noncommercial or no-competitor restriction is added. Repository visibility and release publication remain separate from this licensing decision.
