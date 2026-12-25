# Native Dependency Diet and License Reduction (Tiers 1 to 5)

## Purpose

Reduce third-party licensing obligations, eliminate all remaining unresolved strict-audit records
in `third-party/README.md`, and replace heavyweight cross-platform npm and bundled binary
dependencies with fast, first-party, Apple Silicon hardware-accelerated macOS native subsystems
and zero-dependency TypeScript/React implementations.

## Five-Tier Architecture

### Tier 1: Prune Retired Heavyweight Dependencies
- Remove the ten already-retired runtime dependencies with zero code imports from
  `packages/ui/package.json` and `packages/desktop/package.json`:
  `@extend-ai/react-xlsx`, `@extend-ai/react-docx`, `docx-preview`, `@aiden0z/pptx-renderer`,
  `three`, `@pixiv/three-vrm`, `maplibre-gl`, `pdfjs-dist`, `react-pdf`, and `@lmstudio/sdk`
  (plus `@types/three` from `packages/ui/package.json`).
- Removes `@napi-rs/canvas` (embedded Skia), `jszip`, and ~100 transitive npm packages from the
  production graph and closes the embedded Skia strict-audit record.

### Tier 2: macOS-Native Image Pipeline, Proxy Agent, and First-Party HTML Extractor
- **Native Image Engine (replaces `jimp`, -58 npm packages):**
  - Compiled Apple Silicon macOS native helper (`orvlet-image-native`, Objective-C++/Swift/C++ using
    `ImageIO`, `CoreGraphics`, `Accelerate/vImage` SIMD Lanczos resampling, and optional
    `CoreImage`/Metal acceleration when GPU is permitted; defaults to pure-CPU `Accelerate`/`vImage`
    and `CoreGraphics` when `ORVLET_PURE_CPU=1`).
  - Zero-dependency pure-TypeScript PNG/JPEG/GIF/WebP/BMP header and RGBA codec fallback when the
    native binary is unavailable or on non-macOS hosts.
  - Preserves all public interfaces in `apps/orvlet-cli/packages/adapters/src/image/`.
- **Native Proxy Client (replaces `proxy-agent`, `quickjs-wasi`, embedded `QuickJS-NG`, -24 npm packages):**
  - First-party Node `http.Agent` / `https.Agent` `HTTP CONNECT` and SOCKS5 proxy client honoring
    `HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, and macOS System Configuration (`scutil --proxy`).
  - Read SOCKS5 replies field by field without losing buffered bytes. The same target must work
    when a proxy writes the reply at once or fragments it across several packets. Reject truncated
    replies and close the proxy connection on cancellation, including during authentication.
  Accept only an offered authentication method. For username and password authentication
  check the byte lengths before sending and the reply version and status before CONNECT.
  Reject unknown address types, invalid reserved bytes and empty reply domains. Release the
  socket on any negotiation failure, without waiting for the peer to disconnect.
  - Removes `quickjs-wasi` and embedded `QuickJS-NG`, closing two strict-audit blockers.
- **First-Party HTML/XML Extractor (replaces `cheerio`, -17 npm packages):**
  - Deterministic zero-dependency HTML/XML DOM and CSS/JSON-LD query module for merchant feed and
    product page parsing in `apps/orvlet-cli/packages/core/src/tool/merchant/`.

### Tier 3: Apple Silicon ARM64 NEON SIMD + GCD Native Search Engine
- **First-Party `orvlet-search` (replaces `ripgrep@0.3.1` WASM + bundled `ripgrep`/`ugrep`, -117 Rust crate notices):**
  - Zero-dependency C++20/Objective-C++ native macOS binary (`packages/desktop/native/orvlet-search/`)
    combining `mmap`, ARM64 NEON (`arm_neon.h` `vceqq_u8` 16-byte/64-byte SIMD literal scan),
    Grand Central Dispatch (`dispatch_apply`) multi-core parallel traversal, `.gitignore` filtering,
    and binary-file detection.
  - Pure-CPU SIMD execution (`0` GPU usage, `0` third-party crates).
  - Removes `ripgrep@0.3.1` from `apps/orvlet-cli/packages/adapters/package.json`, removes the
    unresolved `ripgrep@0.3.1` WASM notice record, and keeps a deterministic pure-Node fallback.

### Tier 4: First-Party Scroll-Lock Compatibility Package
- **`packages/compat-react-remove-scroll-bar` (closes final strict-audit blocker `react-remove-scroll-bar@2.3.8`):**
  - Original Apache-2.0 workspace package wired through root `pnpm.overrides`
    (`file:./packages/compat-react-remove-scroll-bar`), matching `packages/compat-boolbase`,
    `packages/compat-semaphore`, and `packages/compat-unsafe-pointer`.
  - Preserves `RemoveScrollBar`, `getGapWidth`, `zeroRightClassName`, `fullWidthClassName`,
    `noScrollbarsClassName`, and `removedBarSizeVariable` semantics for Radix overlays.

### Tier 5: First-Party GPU-Composited Markdown, Syntax, Math, Diagram, Chart, and Workflow Flow
- Replace `streamdown`, `@streamdown/math`, `@streamdown/cjk`, `@streamdown/code`,
  `@streamdown/mermaid`, `shiki`, `katex`, `mermaid`, `recharts`, and `@xyflow/react` (-201+ npm
  packages) with zero-dependency, GPU-composited (`transform: translate3d`, `will-change`, SVG/CSS
  layers) first-party React and TypeScript engines:
  - **First-Party Syntax Tokenizer:** Fast regex/state-machine multi-language tokenizer supporting
    TypeScript, JavaScript, TSX/JSX, Swift, Metal, Python, Rust, Go, C/C++, SQL, JSON, YAML, HTML,
    CSS, Bash, Diff, and Markdown, with light/dark semantic CSS tokens (`orvlet-syntax-*`) and TUI ANSI mapping.
  - **First-Party Streaming Markdown + Math + CJK + Mermaid SVG Engine:** Streaming GFM parser
    (headings, lists, task lists, tables, blockquotes, fenced code, inline code, links, images,
    strikethrough, CJK emphasis safety), native TeX-to-Unicode/MathML renderer, and interactive
    first-party Mermaid flowchart/sequence/state/ER/class SVG layout engine.
  - **First-Party SVG Chart Engine:** Responsive GPU-composited Pie, Bar, Line, and Area charts
    with interactive hover tooltips, legends, and accessible ARIA summaries replacing `recharts`.
  - **First-Party Workflow Canvas Engine:** Hardware-composited pan/zoom (`translate3d` + wheel/drag),
    cubic Bezier edges, selectable nodes, handles, minimap/panel/controls/toolbar primitives
    replacing `@xyflow/react`.

## Safety and Compliance Rules

- All existing third-party copyright and license notices for retained dependencies remain preserved.
- Former override/embedded records of removed packages move to `third-party/replaced-dependencies.json`
  as historical records (scope changes, never fabricated upstream notices).
- Every verification run stays 100% pure CPU when GPU lock is held (`ORVLET_PURE_CPU=1`).
- Verified via `node scripts/licenses.mjs notices`, `node scripts/licenses.mjs check --strict`,
  `pnpm sbom`, `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm spec:lint`,
  `pnpm test:public-export`, and targeted behavior test suites.
