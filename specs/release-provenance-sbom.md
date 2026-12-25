# Release SBOM and license gate

## Goal

Every public release can be accompanied by a machine-readable software bill
of materials (SBOM) and a license scan, generated from the same verified
third-party inventory that produces `THIRD-PARTY-NOTICES.md`. This is one part
of the release provenance; it does not by itself complete the
provenance audit, contributor-rights record or trademark registration.

## Behavior

- `scripts/generate-sbom.mjs` is a pure, offline transform of
  `third-party/inventory.json` plus the root `package.json` identity. It
  reads no `node_modules`, contacts no network and installs nothing.
- Output is CycloneDX 1.5 JSON. The root component is the Orvlet application
  (`pkg:npm/<name>@<version>`). Each inventory package becomes one library
  component with its exact name, version, package URL
  (`pkg:npm/...`), declared license identifier and repository as an external
  reference when the inventory recorded one.
- The inventory records SHA-256 hashes of original license/notice texts, not
  of package archives. Those hashes are carried as component properties
  (`orvlet:notice-sha256:<member>`), never presented as component artifact
  hashes. Components never gain invented hashes, licenses or suppliers.
- Output is deterministic: components are sorted by name then version, keys
  are emitted in a fixed order, and no timestamp or host data is embedded, so
  the same inventory always produces byte-identical SBOM output.
- Scope is stated in the document (`metadata.properties`): the production
  dependency union across workspace distributions recorded by the inventory,
  not a per-installer SBOM. A per-installer SBOM remains a packaging-time
  step for each signed artifact.
- Copied source/assets and records still requiring review stay visible: the
  count of `reviewRequired` inventory records is carried as a document
  property, so an SBOM never silently certifies unresolved evidence.
- Usage: `node scripts/generate-sbom.mjs` writes the SBOM to stdout;
  `--write <path>` writes it to a file instead. `pnpm sbom` writes
  `sbom.cdx.json` at the repository root for a release.

## License gate

`node scripts/licenses.mjs check` remains the license scan: it fails when an
installed package's license is outside the allowlist and verifies notice
freshness (`--strict` before redistribution). The SBOM test runs in the root
test suite, so the release validation script exercises SBOM generation on
every integration validation. The full license scan needs an installed
workspace and stays an explicit release step.

The release stage (`scripts/release-stage.mjs`, `specs/release-distribution.md`)
is where both become a gate on a public release: it refuses to stage when
`licenses.mjs check` fails (for example a stale inventory input) or when any
inventory record still needs review, unless an explicit override is passed,
and every override is written into `release-provenance.json`. The staged
`sbom.cdx.json` and its SHA-256 travel with the release.

### In-repo replacements

A small npm package whose original complete notice cannot be obtained may be
replaced by original Orvlet code instead of staying on the strict review list.
A replacement keeps the behavior its callers rely on, is covered by tests, and
removes the package from both the locked and the installed graph. Closing a
record this way is a scope change, never a claim that the missing notice was
obtained: the former override record moves to
`third-party/replaced-dependencies.json` (history, not read by the generator),
and the record returns to review if its package comes back.

- A direct dependency is replaced in the importing module and dropped from
  its manifest: `@hono/node-ws` by `packages/server/src/nodeWebSocketUpgrade.ts`
  (every upgrade request still runs the whole Hono app, so the origin/host
  guard, token check and one-time `/ws/host` capability apply before the
  handshake, and a route that does not accept the upgrade answers with the
  app's status and closes). `packages/ui/src/lib/ansiText.ts` replaces
  `ansi-to-react`. SGR colors and styles become inline styles. Other escape
  sequences are removed. A carriage return overwrites its line. Text is
  always rendered as text.
- The terminal uses the in-repository replacement for
  `unsafe-pointer` by `packages/compat-unsafe-pointer` (the TUI FFI path keeps
  address and zero-copy ArrayBuffer conversions, overridden with `file:` for
  `@mbears/opentui-core`). Its bounded null-byte search examines only the
  supplied window. A zero-byte window returns -1 without reading memory.
  The legacy -1 sentinel requests a null-terminated string. Invalid lengths
  must never become an unbounded read. The optional multi-platform source
  build uses this same implementation as described in [CLI updates](cli-self-update.md).
- A transitive dependency is replaced by a private workspace package with the
  same name and a `-orvlet.N` version, installed through a root
  `pnpm.overrides` `file:` entry (a `workspace:` override is not linked for
  transitive dependents by the hoisted linker): `boolbase` by
  `packages/compat-boolbase`, `semaphore` by `packages/compat-semaphore`.
  Being workspace projects, they are first-party in the inventory; the test
  suite asserts that each dependent resolves the replacement.

## Provenance report

`node scripts/provenance-report.mjs [--commit <ref>] [--write <file>]`
(`pnpm provenance`) produces a deterministic JSON inventory of one commit for
diligence, from read-only git plumbing and the checked-in
`third-party/provenance-config.json`:

- Contributors by commit author (name, commit count, first and last date),
  with upstream ZCode import commits identified as the ancestors of
  `upstream.lastImportCommit` and labeled with the upstream license.
  Co-author trailers are counted separately and classified as assistant
  (matching `assistantTrailerPattern`) or person. E-mail addresses are never
  recorded.
- A `rightsBasis` per author from `rightsRecords` (or the upstream import);
  authors without one are listed in `summary.contributorsWithoutRightsRecord`.
  This is the input to a contributor assignment/CLA decision, not a record of
  one.
- SPDX license headers (first 10 lines) and copyright lines (first 15 lines)
  across `scanRoots`, counted by license and holder. Files whose header names
  a non-project license or a holder other than the Orvlet contributors, the
  engine author or Z.AI are listed with `inventoried: true|false`: whether a
  `roots`/`paths` entry in `third-party/inventory.json`,
  `copied-components.json` or `embedded-components.json`, or an
  `adaptedSource` or `localPatches[].file` entry in
  `third-party/orvlet-engine/sources.json`, covers the file.
- The report is an engineering inventory for counsel; it makes no legal
  determination.

Provenance chain of an official release: source commit → Developer ID signed, notarized and stapled DMG → staged
`release-provenance.json` (commit, asset hashes, notice hashes, SBOM hash,
license-gate result, notarization identity) → `SHA256SUMS` over every
published file → Ed25519-signed update feed naming each asset's SHA-256 and
size → GitHub Release on the public releases repository. Forks can copy the
code under Apache-2.0 but not the feed key, the Developer ID identity or the
official channels named in `TRADEMARK.md`.


## Failure semantics

- A missing, unreadable or malformed inventory or root manifest exits
  non-zero and writes nothing.
- An inventory package without a name or version is refused, not skipped:
  silent omission would make the SBOM look complete when it is not.

## Verification

- `tests/release-sbom.test.mjs`: deterministic output, CycloneDX shape,
  root/component package URLs, license and repository carry-through, notice
  hashes as properties (never artifact hashes), unresolved-record count, and
  refusal of malformed inventory entries.
- `node scripts/licenses.mjs check` in an installed workspace (release step).
- `tests/third-party-notice-inputs.test.mjs`: a manifest hash ignores
  `version`, `orvletReleaseVersion`, scripts and formatting but changes with
  dependencies, overrides, patch order and name; the freshness check passes
  after a version bump and refuses a dependency change, a changed license
  file, an inventory without the current field list, a whole-file manifest
  hash and an unparseable manifest; strict mode still refuses review records;
  the checked-in inventory records the root manifest this way.
- `tests/compat-dependency-replacements.row1607.test.mjs`,
  `tests/node-websocket-upgrade.row1607.test.ts` and
  `packages/ui/test/ansiText.row1607.test.tsx`: the in-repo replacements
  resolve for their dependents, keep the behavior callers rely on, and the
  replaced packages are absent from the lockfile, notice overrides, inventory
  and review list.
- `tests/provenance-report.test.mjs`: against a temporary git repository,
  author and co-author counts, the upstream boundary, rights records and the
  unrecorded list, no e-mail addresses, SPDX and copyright header counts,
  inventory coverage of third-party headers, determinism and the CLI reading
  configuration and inventories from the commit.
- `tests/release-stage.test.ts`: the release gate (see
  `specs/release-distribution.md`).
