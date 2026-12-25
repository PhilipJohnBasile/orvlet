# Third-party distribution evidence

`THIRD-PARTY-NOTICES.md` and `inventory.json` are generated from the installed and locked production dependency graphs, copied source/assets, and recorded native tools. The inventory is a conservative union across supported distributions, not proof that every listed package is in every installer. Target-specific Electron/Chromium notices and independent Node runtime notices are also staged by the packaging scripts.

Run `node scripts/licenses.mjs notices` after changing a manifest, dependency lock, copied source, or evidence record. `node scripts/licenses.mjs check` verifies license identifiers and notice freshness. Run `node scripts/licenses.mjs check --strict` before redistribution; the non-strict check does not close unresolved original notices or native build provenance.

Never manufacture a copyright holder or year from an npm author field. Preserve exact upstream text, the source URL or archive member, and its hash. A package's SPDX identifier is useful evidence but does not replace missing original notice text. Existing publisher declarations and standard terms are explicitly identified as such in the generated notices.

## Brand logos, 2026-12-13

A shipped brand image needs a recorded source, license text and pinned revision in this repository (`specs/provider-neutral-models.md`, "Brand marks and monograms"). The only brand artwork that meets this is the agent-provider path geometry from T3 Code at `935818e422f9b58c46e14d70f4ef386fa3575105` (MIT, copied component "T3 Code provider icon geometry", roots `agent-provider-icon-sources.json` and `agentProviderMarks.ts`). The Material Icon Theme file-type icons are a separate copied component with their own MIT record.

The 87 other files under `packages/ui/src/assets/provider-icons/` were removed: the model-family, hub, runtime and cloud-provider SVGs attributed to `@lobehub/icons-static-svg@1.104.0` (no license text recorded), logos downloaded from brand pages and Hugging Face organization avatars (source URL recorded, no license), three `logo-*.svg` files with no record, their `model-provider-logo-sources.json`, and the Antigravity PNG (byte-identical to the base64 image in T3's `Icons.tsx` at the pinned commit, but with no record of where T3 obtained it). An inline Apple logo path and a drawn imitation of Antigravity's mark were removed from the code as well. Each now draws `BrandMonogram`, an original neutral letter tile. Nothing was fetched to look for missing licenses.

The nine generic PNG icons under `packages/ui/src/assets/plugin-icons/` (six official plugin icons) and `packages/ui/src/assets/document-skill-icons/` (three example-prompt document icons) arrived in the initial import with no recorded origin in the repository. They were removed the same day and replaced by original glyphs drawn in code (`packages/ui/src/lib/bundledPluginGlyphs.ts`).

## Build dependency correction, 2026-09-24

`shadcn@4.1.1` is a development tool. The only application import is `shadcn/tailwind.css` in `packages/ui/src/styles.css`, which Tailwind compiles during the renderer build. Its command-line implementation and the MSW dependency tree are not runtime imports. The package now belongs in `devDependencies`; its exact stylesheet remains a hashed input in `copied-components.json` and its original MIT notice remains in the generated distribution notices.

The stylesheet and license were compared byte for byte against `package/dist/tailwind.css` and `package/LICENSE.md` from [the 4.1.1 npm archive](https://registry.npmjs.org/shadcn/-/shadcn-4.1.1.tgz), after verifying the archive's published SHA-512 integrity. The archive SHA-256 is `3cb4a4b2801e4c4a8bae3d1b4474302bfbf3459c688aa32d774b153826ac7085`; the stylesheet SHA-256 is `146941ac3ff65496fdf1cb306e697255328e4dadc7c105d66e36bb031b00f6d6`.

The installed and locked production graphs both exclude `strict-event-emitter@0.5.1`, `@open-draft/deferred-promise@2.2.0`, and `is-node-process@1.2.0` after this correction. Their original unresolved records, plus the complete `data-uri-to-buffer@4.0.1` notice override, are retained in `development-review.json`. This is a correction of distribution scope, not a claim that their missing upstream notices were obtained. Reassess them if distributing development dependencies.

## Remaining distribution evidence

All seven records previously tracked on 2026-09-24 / 2026-10-20 have been closed by removing or replacing the underlying third-party components with first-party Orvlet code (recorded as historical scope changes in `third-party/replaced-dependencies.json`; see `specs/native-dependency-diet-and-license-reduction.md`). `node scripts/licenses.mjs check --strict` exits `0` with `reviewRequired: []` and `embedded: []`.

| Component | Affected material | Resolution (2026-11-13 / 2026-12-09) |
| --- | --- | --- |
| React Best Practices skill | Contributor guidance in `.agents/skills/react-best-practices` | Replaced on 2026-11-13 with Orvlet-authored guidance (`SKILL.md`, `README.md`, `metadata.json`). |
| `unsafe-pointer@0.2.0` | CLI TUI through `@mbears/opentui-core` | Replaced on 2026-11-13 by original Orvlet code in `packages/compat-unsafe-pointer` (pnpm override). |
| `react-remove-scroll-bar@2.3.8` | Radix dialogs, menus, popovers and selects | Replaced on 2026-12-09 by original Orvlet code in `packages/compat-react-remove-scroll-bar` (pnpm override using Chromium 146 `overscroll-behavior` and `scrollbar-gutter`). |
| `quickjs-wasi@2.2.0` & embedded `QuickJS-NG` | PAC proxy support through `proxy-agent` | Removed on 2026-12-09 by replacing `proxy-agent` with first-party Node HTTP/HTTPS CONNECT & SOCKS5 `NativeProxyAgent` (`apps/orvlet-cli/packages/adapters/src/network/native-proxy-agent.ts`). |
| Skia inside `@napi-rs/canvas@0.1.100` | Native canvas dependency pulled in by retired PDF/PPTX renderers | Removed on 2026-12-09 by pruning the ten already-retired renderer dependencies from `packages/ui/package.json` and `packages/desktop/package.json`. |
| ripgrep inside `ripgrep@0.3.1` WASM module | Bundled `ripgrep` WASM search module | Replaced on 2026-12-09 by Orvlet's first-party Apple Silicon ARM64 NEON SIMD + GCD native binary (`packages/desktop/native/orvlet-search/orvlet_search.mm`) and pure-TS fallback (`native-search-fallback.ts`). |

## Closed by five-tier native dependency diet, 2026-12-09

Across Tiers 1 to 5 (`specs/native-dependency-diet-and-license-reduction.md`), Orvlet cut the production npm closure from `843` packages to `416` packages (`-427`, `-50.7%`), reduced embedded C/WASM engines from `2` to `0`, and closed all remaining strict-audit records:
- **Tier 1:** Pruned 10 retired dependencies (`@extend-ai/react-xlsx`, `@extend-ai/react-docx`, `docx-preview`, `@aiden0z/pptx-renderer`, `three`, `@pixiv/three-vrm`, `maplibre-gl`, `pdfjs-dist`, `react-pdf`, `@lmstudio/sdk`), removing `@napi-rs/canvas` (Skia) and `jszip`.
- **Tier 2:** Replaced `jimp` (first-party `bitmap-codec.ts` + macOS `ImageIO`/`vImage` helper), `proxy-agent` (`NativeProxyAgent`, dropping `quickjs-wasi` & `QuickJS-NG`), and `cheerio` (`markup-parser.ts`).
- **Tier 3:** Replaced `ripgrep@0.3.1` WASM with Apple Silicon ARM64 NEON SIMD + GCD + `mmap` `orvlet-search` and `native-search-fallback.ts`.
- **Tier 4:** Replaced `react-remove-scroll-bar@2.3.8` via `packages/compat-react-remove-scroll-bar` (`pnpm.overrides`).
- **Tier 5:** Replaced `streamdown`, `@streamdown/{cjk,code,math,mermaid}`, `remark-cjk-friendly-gfm-strikethrough`, `shiki`, `katex`, `mermaid`, `recharts`, and `@xyflow/react` with first-party `@orvlet/shared/native-syntax` (native Chromium 146 MathML Core, CSS Custom Highlight API syntax tokenizer, pure SVG Mermaid) and GPU-composited `orvletMarkdown.tsx`, `orvletCharts.tsx`, and `orvletFlow.tsx`.

The six macOS/Linux ripgrep archive variants inspected use Rust revisions `6b00bc3880198600130e1cf62b8f8a93494488cc` (14.1.1) and `fc594f15669680fa70d255faec3ca3fb507c3405` (legacy macOS 13.0.0). Their original license/COPYRIGHT snapshots are already retained.

Dependency paths were inspected with `pnpm why --recursive --prod --json`. Production closure was checked through `readWorkspaceProductionGraph`, which compares the installed graph against `pnpm-lock.yaml` rather than relying on package names alone. All unresolved entries remain visible to the strict check.

## Closed by in-repo replacement, 2026-10-20

Four review records were closed by removing the packages from every distribution, not by obtaining their missing upstream notices. Their original records are kept in `replaced-dependencies.json`; reassess one if its package returns.

| Former package | Replacement | Also removed from the graph |
| --- | --- | --- |
| `@hono/node-ws@1.3.0` | `packages/server/src/nodeWebSocketUpgrade.ts`, built on the already-locked `ws` and `hono` | none |
| `ansi-to-react@6.2.6` | `packages/ui/src/lib/ansiText.ts`, used by the ai-elements Terminal | `anser@2.3.5`, `escape-carriage@1.3.1`, `linkify-it@3.0.3`, `uc.micro@1.0.6` |
| `boolbase@1.0.0` | `packages/compat-boolbase`, installed for `css-select`, `nth-check` and `cheerio-select` through the root `pnpm.overrides` entry `file:./packages/compat-boolbase` | none |
| `semaphore@1.1.0` | `packages/compat-semaphore`, installed for `http-mitm-proxy` (workspace debug proxy) through `file:./packages/compat-semaphore` | none |

The replacements are original Orvlet code under the repository's Apache-2.0 license. They are workspace packages, so the inventory treats them as first-party. `tests/compat-dependency-replacements.row1607.test.mjs`, `tests/node-websocket-upgrade.row1607.test.ts` and `packages/ui/test/ansiText.row1607.test.tsx` check their resolution and behavior.

Not replaced, with the reason:

- `react-remove-scroll-bar@2.3.8` is a fixed dependency of `react-remove-scroll`, which `@radix-ui/react-dialog`, `react-menu` (dropdown and context menus), `react-popover` and `react-select` depend on for scroll locking. A substitute would mean overriding a Radix internal with a behavioral fork, so this was not done.
- `unsafe-pointer@0.2.0` is reached only through the patched `@mbears/opentui-core` CLI renderer, which declares it as a dependency.
- `quickjs-wasi@2.2.0` (and its QuickJS-NG build provenance) is reached through `proxy-agent` / `pac-proxy-agent` for PAC proxy support. Reproducing the package from pinned QuickJS-NG sources needs the WASI SDK 32 toolchain download, which was not possible under the 2026-10-20 download freeze.
- The React Best Practices skill and Skia inside `@napi-rs/canvas` are content and native-build records, not small replaceable modules.

## Closed: Windows ripgrep Rust standard library, 2026-09-26

The unresolved record for Rust standard library revision `6a6eaca656978778f7c1c750ee0c3db87f8bffb2` covered only the two Windows ripgrep 14.1.1 archives. Orvlet no longer ships for Windows (`specs/standalone-desktop.md`, "Platform support"), and those archives and the Windows ugrep 7.8.4 archives were removed from `apps/orvlet-cli/dependencies/native-search`, from `SHA256SUMS` and from `third-party/native-search/sources.json`. The record is closed because the binaries are no longer distributed, not because the missing source/notice bundle was obtained. The Rust crate notices that remain in `sources.json` (including the `winapi`/`windows-*` crates) follow the documented scope: they cover ripgrep's complete upstream `Cargo.lock`, not only the crates linked on a given platform.
