> **Historical — superseded by [Orvlet status](../standalone-status.md) and [specs/english-only.md](../../specs/english-only.md).**
> Archived 2026-09-25. Figures and statements below describe the English migration as measured when it
> was written and are not updated.

# English-only source migration

English is now the only shipped interface language. The Chinese UI and CLI catalogs are removed, not retained as translated duplicates. Legacy language settings normalize to English; projects, sessions, provider credentials, permission settings and storage paths are not reset. Existing feedback metadata is recognized and given English labels.

The migration covers first-party UTF-8 source text, errors, default prompts, comments, tests, installer text and documentation. Original third-party notices remain verbatim. Four copyright lines contain authors' original names; the source check permits exactly those lines, not a directory exemption. Unicode character classes and input compatibility mappings remain supported. User-authored content is not translated or filtered.

## Repeatable checks

```sh
pnpm check:english
pnpm test:english
pnpm typecheck
pnpm lint
pnpm architecture:check
```

The source check scans tracked and nonignored untracked UTF-8 text and paths, including supplementary Han blocks, escaped code strings and numeric markup entities. It preserves four exact copyright lines and reports binary files separately. It does not OCR pixels or inspect historical Git objects or external dependencies. Its regression tests ensure escaped prose cannot evade the check. Language regressions cover legacy preference normalization, the removal of both catalogs, the English UI catalog containing no untranslated text (entries leave it only when their feature is retired or no source references them), formatting, Unicode handling and legacy feedback metadata.

## Editorial review status (measured 2026-09-21)

Chinese source text is absent and mechanically checked. Comment *fluency* is a separate, unfinished
editorial program: the machine translation left word-salad sentences in code comments (for example
"Working time ( off-peak" or "The question tasks-index of automations"). A heuristic scan for
glossary-style artefacts (`The <noun> of ...`, `working time`, `not to`, `Nothing to do with`,
`the same as the same`) flags **4,289 comment lines across 1,266 files**; the real total is higher
because the scan only matches known patterns and only inspects comment lines.

Priority order for the remaining pass, highest user value first:

1. User-visible strings — audited 2026-09-21: the English UI catalog values are fluent. Re-audited
   2026-09-25: the catalog no longer names the upstream vendor or its plans, and the unused
   login/logout entries were removed; `tests/orvlet-identity.test.mjs` now fails if a vendor name
   reappears in the catalog, native menus, installer strings or CLI/TUI copy.
2. Comments that state safety, permission, ownership, or protocol invariants.
3. Comments in the modules an outside contributor opens first: `packages/services/src/node.ts`,
   `packages/services/src/orvlet-agent/**`, `packages/desktop/src/main/**`, `packages/ui/src/v4/**`,
   `apps/orvlet-cli/packages/{bootstrap,core}/**`.
4. Remaining comments and historical documents.

Rewrites MUST be checked against the code they describe. Rewriting a comment that documents an
invariant without re-reading the implementation risks documenting behaviour that does not exist, which
is worse than leaving machine-translated prose. This session therefore did not rewrite those 4,289
lines; it recorded the measurement and the method so the work is reviewable and resumable.

## Product branding and logo

The desktop/CLI product name is Orvlet. The application mark is an open orbit ring with a satellite dot
wrapping a terminal prompt caret, defined once in `packages/desktop/build/icon-source.svg` and mirrored
in-app by `packages/ui/src/components/ui/OrvletLogo.tsx` (drawn in `currentColor` so it follows the
theme). Raster icon sets live in `packages/desktop/build/icons/**` and `public/logo/icons/**`;
`icon.icns` is built from the 16/32/64/128/256/512/1024 PNGs and `icon.ico` packs the 16-256 PNGs as
PNG-compressed entries. `icon_installer.*` and `icon_windows.png` use the same mark. Internal package
names, `.orvlet` storage paths and protocol identifiers remain unchanged by design.

## Translation provenance and limitations

This was a machine-assisted maintenance operation using Helsinki-NLP/opus-mt-zh-en (CC-BY-4.0) and facebook/m2m100_418M (MIT), with 1,053 reviewed terminology/correctness overrides and separately reviewed security, privacy, permission, locale and migration code. These models and translation packages are not runtime dependencies and are not shipped in the application. Original English translations were reused where available. Source model attribution: https://huggingface.co/Helsinki-NLP/opus-mt-zh-en and https://huggingface.co/facebook/m2m100_418M.

Automated coverage establishes that Chinese first-party text is absent; parsing and build checks establish structural compatibility. Neither proves that every translated sentence is fluent or semantically exact. Large historical documents and lower-priority comments remain candidates for editorial review. Security-sensitive permission comments and the first-party privacy/security notice received direct review rather than relying on generated text alone.

Consult the PR validation report for the exact tested commit and results. The separate native-only desktop typecheck is not equivalent to the workspace check. This language migration does not claim completion of vendor-module removal, packaged offline startup,
real-model operation, or end-to-end profile/persistence/approval qualification. The comment-fluency
program above is explicitly unfinished; see its measured surface and method. Git history and main are not rewritten.

## Integration verification

Translation is reconciled with the physical vendor-code deletions; retired files are not restored from the translation candidate. The scanner decodes UTF-8 before classifying binary files, so embedded null separators cannot hide untranslated source. The four affected source files have translated comments and equivalent numerical null separators. User input and Unicode algorithms remain supported. Original notices retain four exact copyright-line exceptions. Binary image content and historical Git commits are outside this text-source audit. Textual coverage is not a guarantee of perfect translation quality.
