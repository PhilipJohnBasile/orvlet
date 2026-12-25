# English-only Orvlet

## Required behavior

English is the only shipped application language. This supersedes earlier instructions to preserve a selected Chinese interface language. Existing Chinese or automatic locale preferences resolve to English without resetting projects, sessions, provider credentials, permissions, or other settings. Desktop, web, CLI, native dialogs, installer text, errors, default prompts, examples, comments, tests, and first-party documentation must use English.

The renderer formats the English catalog's simple count expressions with the singular
form for one and the plural form for other counts. Task deletion, automation cleanup,
queued attachment and sound clip messages must show the actual count and words.
Substitute each named value once as literal text, including dollar signs and braces in
a title or file name. Use the production provider in regression tests.

## Ownership and compatibility

The existing settings schema owns persisted locale normalization. The existing UI internationalization provider owns the renderer locale and broadcasts. The CLI internationalization package owns CLI locale resolution. Do not introduce another mutable locale store. Historical locale identifiers may remain as input-compatibility values, but must never select a Chinese catalog or output Chinese copy. Remove the Chinese catalogs and language-selector entries rather than keeping translated duplicates. With a single language there is no language picker, language badge or Language menu in the interface, and no `/locale` or `/language` slash command in the CLI or the shared slash-command help (typing one is reported as an unknown command); normalization of stored preferences remains.

Translate text without rewriting program structure, interpolations, command names, URLs, security checks, regular-expression syntax, or local-data paths. Preserve Unicode text processing; a character-class definition is not an interface language. Unicode-specific regression fixtures may use explicit code points when their purpose requires those characters. Never encode untranslated interface text as Unicode escapes to make a scan pass.

Third-party license and copyright notices are verbatim upstream material. Preserve the four existing copyright lines containing authors' original names in THIRD-PARTY-NOTICES.md. Their exact text must be checked, not covered by a broad directory exemption. NOTICE.md is the short Apache-2.0 attribution notice. The upstream feature notice is kept, translated, in docs/archive/upstream-notice.md; its still-relevant warnings live, updated to current behavior, in docs/safety-and-permissions.md. Neither may present historical upstream behavior as current release qualification.

## Verification

1. Scan every Git-tracked UTF-8 text file and path for Han characters, including supplementary blocks, and for escaped Han literals. Report precise exceptions; do not silently skip first-party modules, tests, comments, prompts, or documentation.
2. Confirm the Chinese catalogs and selectable Chinese locale entries are absent, every existing English message key is retained, and legacy Chinese/automatic locale inputs resolve to English.
3. Preserve literal interpolation placeholders and executable code; reject new parse errors or missing translations rather than inserting empty strings or generic placeholder messages.
   For source-comment repair batches, compare parsed source with the preceding revision after removing comments. Restore any code hidden by a missing comment terminator, and keep JSX comment delimiters balanced. Review diagnostic-message changes and comments inside embedded scripts separately from ordinary source comments.
4. Run identity, standalone, locale-migration and Unicode regression tests, workspace typecheck, lint, architecture checks, desktop bundles, and CLI build/help. Report the separate native-only diagnostic independently.
5. Keep translation tooling and model weights out of application dependencies. Machine-assisted translation is a build-time maintenance operation, not a runtime service.
6. Qualify the preference migration in the real desktop app with the opt-in acceptance `tests/fixtures/legacy-language-cold-restart-real-app.row986.mjs`. It starts the source app four times on one disposable profile. The first run saves a generated test API key in Settings and creates a task with user-written text in another script, a user-chosen title and unrelated settings. The profile then gets a legacy preference: `localePreference` `zh-CN` or `system`, or only `locale` `zh-CN`, plus `zh-CN` in the renderer's legacy `orvlet-locale-preference` and `orvlet-locale` storage. The second run must show English copy, Settings and native menus. It must also keep the task, its conversation and the user's text unchanged, keep every unrelated setting, and store `en-US`. The third run is a cold restart and must show the same state, and the restored task must continue with its history, the saved credential and the chosen model; the credential store and provider configuration stay byte-identical across every run. Malformed language input is refused or reported, never silently applied: in the third run, a language value outside the schema typed into Settings → Data & storage → Edit configuration JSON is refused with the setting named and `setting.json` left byte-for-byte unchanged. The fourth run starts with unusable stored `locale` and `localePreference` values; the settings service reports the field names (never the values) in its log, the interface stays English, and the task, the user's text, the credential, the model choice and every other setting are kept.

Translation completion does not establish packaged offline startup, real-model qualification, or completion of the separate vendor-module removal workstream. Record those results independently. Do not rewrite Git history or remove upstream attribution.

## Copy audit status (row 459, 2026-10-13)

Executed on `wf/row459` from `origin/main` at `ad1e53165`:

- `node scripts/check-english-source.mjs` (existing gate, unmodified): 21,544 text files and 787 binary files scanned; 1,251 findings in 84 files. The gate is red. Findings are classified in `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row459/copy-audit-classification.json`: 1,143 in generated evidence receipts (model reference outputs holding Chinese vocabulary), 62 in `docs/model-coverage` data, 24 in Unicode regression fixtures, 20 in Python reference scripts, 1 in a spec with Unicode examples, and 1 in shipped source (`apps/orvlet-cli/packages/core/src/tool/url-provenance-words.ts`, a CJK punctuation word list used for URL trailing-punctuation trimming, the same category as the existing `FULL_WIDTH_ALLOWLIST` entries).
- The latest packaged renderer bundle on disk (`packages/desktop/dist-apps-20261009-5`, 11 JS/HTML files) contains no Han characters and no escaped CJK literals.
- `tests/english-language.test.ts` (9 pass) and `tests/english-source-guard.test.mjs` (10 pass).

Not claimed: the copy audit is not complete for every reachable label and error. The gate's exception policy for generated receipts and data is an owner decision. Exceptions must stay precise and reviewed; this specification does not add a directory exemption and does not change the gate.
