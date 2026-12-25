# Streaming reply moves in window steps (row 2086, ThinkRail parity)

While a reply streams and the reader is following, the transcript stays still until the response edge passes a
trigger point near the bottom of the viewport, then makes one short eased step that lands the edge on a settle
point (`packages/ui/src/v4/streamingWindowStep.ts`). Both points are adjustable fractions of the viewport
height (`normalizeStreamingStepSettings` clamps them and keeps settle above trigger). This is a design idea
only; no ThinkRail code is used, and Orvlet keeps tanstack virtual and `timelineScrollAnchor.ts`.

The decision and easing are implemented and tested as pure functions. Not yet done: driving the step from
the virtualizer's scroll container, the settings UI, and any interaction with `timelineScrollAnchor.ts`
when the reader scrolls away.

Executed: `tsx --test packages/ui/test/streamingWindowStep.row2086.test.ts`. Not run: Electron scroll feel.

## Wiring (second pass)

`ConversationTimeline` calls `streamingStepDelta` from the live-tail resize observer when the reading setting is
"Move in window steps", the reader is following and the live turn is running; otherwise it follows as before. A
step is a 180 ms eased `scrollTop` change; a user scroll cancels it.

Executed: real Electron run `thinkrail-chat-real-app-2.row2044.mjs` (scrollTop sampled every 150 ms while a
reply streamed: it held still between steps).

## O(1) Streaming Conversation Partitioning and Render Perf Pack (row 3315)

During streaming, delta frames mutate only the active tail turn while `rows.window` allocates a new array
reference on each frame. Re-scanning and re-materializing all historical turns on every delta scales
linearly with transcript length and stalls the renderer main thread on long sessions.

- **Single owner and pure derived partition (`packages/ui/src/v4/conversationProjectionStore.ts`)**:
  `ConversationProjectionStore` remains the sole owner of `rows.window`. `getConversationRowsPartition(rows)`
  maintains a `WeakMap<readonly ConversationRow[], ConversationRowsPartition>` mapping each window array
  identity to `{ history, tail }`, where `history` and `tail` have disjoint turn IDs and concatenate to
  `rows`. `advanceConversationRowsPartition(previousRows, nextRows, deltas)` carries the previous `history`
  reference forward in O(delta + tail) time whenever every delta touches only tail turns; structural edits
  (new turn start, history mutation, rewind before tail) omit registration so the next read rebuilds cleanly.
  `memoizeByRows(fn)` provides a shared `WeakMap`-backed per-row-array memoizer.
- **O(1) render-unit selector and cache (`packages/ui/src/v4/conversationTurnRenderUnits.ts`, `packages/ui/src/v4/conversationTurnRenderUnitsCache.ts`)**:
  `createConversationTurnRenderUnitsSelector()` consumes a `ConversationRowsPartition` and returns a
  `ConversationTurnRenderUnitsPartition` (`{ history, tail }`), reusing the entire `history` render-unit
  array by reference when `partition.history` and relevant dependencies (`sessionPhase` for headerless turns,
  `nowMs` for running turns) are unchanged. Zero-allocation `sameItems` and `sameFields` comparators replace
  allocation-heavy shallow comparisons, and `normalizeRenderUnitPosition` avoids cloning `workSegments` when
  nothing changed. `createConversationTurnRenderUnitsBuilder()` preserves its flat-array contract for
  existing callers while accelerating tail-only streaming frames via prefix/partition reuse and preserving all
  Orvlet rules (hidden `assistantText` filtering, `workflowLaunch`, `isPinnedOutsideWorkHistory`, and
  `orchestrationGroup`).
- **Partitioned turn navigator (`packages/ui/src/v4/ConversationTurnNavigator.tsx`, `packages/ui/src/v4/conversationTurnNavigatorHelpers.ts`)**:
  `createConversationTurnNavigatorItemsSelector()` and `createConversationTurnNavigatorQueryRowIdsSelector()`
  consume partitioned render units (`ConversationTurnRenderUnitsPartition`) so streaming deltas re-evaluate
  only the tail turn and keep stable item/array identities once the 220-character preview is saturated.
  `buildPreviewText` streams characters up to `maxPreviewChars` instead of scanning entire messages,
  `resolveConversationTurnNavigatorActiveUnitIndex` uses binary search over ordered items instead of
  per-scroll `Map` allocation, and `resolveConversationTurnNavigatorActiveQueryRowId` finds the active anchor
  in a single allocation-free pass. `ConversationTurnNavigator` accepts either a
  `ConversationTurnRenderUnitsPartition` or a flat `readonly ConversationTurnRenderUnit[]`, memoizes each
  rail item in `ConversationTurnNavigatorItemView`, and uses a custom `memo` comparator that skips updates
  while disabled or when an active query anchor is unchanged.
- **Radix Collapsible, work-item classification, Markdown table, and Reasoning perf guards**:
  - `packages/ui/src/components/ui/collapsible.tsx`: resets
    `[--radix-collapsible-content-height:initial]` and `[--radix-collapsible-content-width:initial]` on the
    inner wrapper div so Radix measurement variables do not inherit into large detail subtrees and force
    full-subtree `RecalcStyle`; scopes fade classes to direct children (`data-[state=...]:[&>div]:...`) so
    nested collapsibles do not collide on shared group state.
  - `packages/ui/src/v4/conversationAssistantWorkItems.ts`: caches immutable `ToolCallRow` classification
    results (`WeakMap<ToolCallRow, AssistantSummaryToolCategory>` and cached legacy/group classification)
    so repeated renders do not re-adapt historical tool rows while preserving Orvlet's `exploreGroup`,
    `executeGroup`, `changesGroup`, `orchestrationGroup`, `cuaGroup`, `externalChildList`, and
    `agentToolCall` groupings.
  - `packages/ui/src/v4/ConversationTurnGroup.tsx`: memoizes the rendered work-item list inside
    `ConversationAssistantWorkItems` (`useMemo`) so unrelated re-renders reuse the JSX tree.
  - `packages/ui/src/components/ai-elements/markdown-table.tsx`: updates the virtual scrollbar thumb via
    `virtualScrollThumbRef` DOM writes (with a committed-style ref guard that skips no-op CSSOM reads and
    writes when `width` and `transform` are unchanged across rapid wheel/scroll callbacks) instead of React
    `useState<CSSProperties>`, keeps `maxWidth: "100%"` and `scrollbarWidth: "100%"` in normal mode to
    prevent pixel-read/React-commit feedback loops, enables width transitions only during explicit user
    expand/collapse toggles, and memoizes the table toolbar (retaining Copy Markdown, Copy HTML, Copy CSV,
    Download CSV, Preview, and Expand controls).
  - `packages/ui/src/components/ai-elements/reasoning.tsx`: guards `setIsStreamingSummaryOverflowing` (and
    `setScrollMaskState` in `ReasoningContent`) against redundant state dispatches when overflow/mask state
    is unchanged, preventing React error #185 loops under rapid streaming `ResizeObserver` callbacks.
  - `packages/ui/src/v4/ConversationTimeline.tsx`: fences the fixed-height virtualized history container with
    `contain: "layout style size"` and each frozen virtualized turn row with `contain: "layout style"` so
    live-tail streaming updates do not trigger full-history Blink layout passes (`history layout time` ratio
    stays `O(1)` near `1.1x` rather than scaling with transcript length).
  - `packages/ui/src/v4/ConversationTurnGroup.tsx`: defers rendering the completed-turn `turn-meta-line`
    footer while `unit.isRunning` so streaming text growth does not push a footer block down on every chunk.

## Gen-4 Zero-Layout-Shift Pure CSS Streaming Markdown Reveal (row 3316) and CJK Bare URLs (row 3317)

Streaming assistant replies in `MessageResponse` (`packages/ui/src/components/ai-elements/message.tsx`,
`packages/ui/src/lib/orvletMarkdown.tsx`, and `packages/ui/src/styles.css`) fade newly arrived words
and CJK characters in smoothly as a pure CSS rehype plugin using `@starting-style`, without
maintaining a second delayed text buffer, without SVG masks or JS range geometry, and without
mutating layout height.

- **Single owner, pure CSS `@starting-style`, and zero layout shift**: `MessageResponse` owns one
  `StreamingRevealState` per message instance (reset whenever `streamingAnimationKey` changes or
  when `streaming` transitions `true` → `false`). Full arrived markdown mounts into the DOM
  immediately on frame 1 so virtual-scroll height measurement and `timelineScrollAnchor.ts` never
  chase delayed text growth. Newly arrived units are wrapped in `display: inline` `<span
  data-orvlet-reveal="new">` elements (and previously revealed frontier units in the active block
  carry `data-orvlet-reveal="settled"` so in-flight fades finish without aborting). Only `opacity`
  (`[data-orvlet-reveal]`) and list marker `color` (`[data-orvlet-reveal-marker]::marker`)
  transition via CSS `@starting-style` and per-unit `transition-delay`
  (`--orvlet-reveal-duration: 300ms`, `--orvlet-reveal-ease: ease-out`, `--orvlet-reveal-delay`,
  `--orvlet-reveal-marker-delay`). No SVG mask (`svg[data-orvlet-reveal-mask]`), DOM `Range`
  rect polling, or `ResizeObserver` mask layer is used. Trailing whitespace at the end of a
  streaming block stays inside the final reveal `<span>` rather than emitting a bare collapsed
  `#text(" ")` sibling, preventing Chromium Blink `LayoutShiftTracker` from recording a synthetic
  shift from block origin to the active line when the next streamed word arrives.
- **Reduced motion**: both `@media (prefers-reduced-motion: reduce)` and `html[data-reduce-motion="reduce"]`
  set `--orvlet-reveal-duration: 0ms`, `transition: none`, `transition-delay: 0ms`, and
  `transition-duration: 0ms` on `[data-orvlet-reveal]` and `[data-orvlet-reveal-marker]::marker`, and
  `MessageResponse` bypasses reveal span wrapping when `usePrefersReducedMotion()` is true for instant 0 ms
  rendering (`0` animated reveal spans).
- **Segmentation, per-block span-count bounding, and AST exclusions**: a module-cached
  `Intl.Segmenter` (`granularity: "word"`, with safe regex fallback if `Intl.Segmenter` is absent
  or throws) splits Latin text into word units and further splits CJK (`Han`, `Hiragana`,
  `Katakana`) runs into individual codepoints. `createStreamingRevealPlugin` evaluates each
  top-level block independently so earlier settled paragraphs never consume the active paragraph's
  span budget or re-animate. Active per-block reveal spans are strictly capped at
  `REVEAL_MAX_BLOCK_SPANS = 240`: when a single block exceeds 240 non-whitespace units, older
  units flush back into coalesced plain text nodes in quantized 64-unit steps
  (`REVEAL_FLUSH_CHUNK_UNITS = 64`), keeping DOM node counts bounded on large single-paragraph
  dumps without shifting sibling keys at the active streaming frontier. `pre`, `svg`, `math`
  (including `code.math-inline`, `code.language-math`, and `span[data-orvlet-mathml]`), `table`,
  and `a` (link) subtrees are excluded from reveal span wrapping while still contributing to block
  text offsets; inline `code` fades as a single atomic unit and `li::marker` schedules immediately
  before the list item's first word.
- **Lag-capped EWMA scheduling, cooperative processor caching, and cache isolation**:
  `planRevealSchedule` maintains an EWMA of arrival rate (`alpha = 0.3`, pause cutoff `300ms`, min
  gap `10ms`) and inter-batch gap (`1.5x` gap factor so desktop continuous streams and mobile
  replayable batches share one pacing path) with lag clamped to `[80ms, 250ms]`
  (`REVEAL_MAX_LAG_MS = 250`, `REVEAL_MAX_INTERVAL_MS = 40`, `REVEAL_MIN_SPREAD_MS = 15`).
  Non-incremental source changes (initial mount past `REVEAL_MAX_DELTA_CHARS = 600`, backfill,
  session switch, rewrite, or `streamingAnimationKey` change) mark all units `settled` with zero
  replay. Each streaming message creates a uniquely named rehype plugin
  (`streamingRevealRehypePlugin$<seq>`) marked non-cacheable so processor caches never alias state
  across messages. `Streamdown` (`packages/ui/src/lib/orvletMarkdown.tsx`) maintains a bounded
  static rendered-history HAST LRU cache (`STATIC_HAST_CACHE`) exclusively for `mode === "static"`
  renders whose remark/rehype plugins are stateless/cacheable; `mode === "streaming"` and any
  streaming reveal plugin strictly bypass this cache so live turns never pollute history and
  settled turns never re-animate or recompute AST/HAST on virtual-scroll remounts.
- **Compatibility invariants**: non-streaming (completed/history) messages keep `chatStaticProsePlugin`
  static prose islands (`data-static-prose`) unchanged and hit the isolated static HAST cache.
  Streaming messages apply the pure CSS reveal plugin without `chatStaticProsePlugin` collapsing
  text nodes, while keeping `InteractiveAnswerBoard` (`AnswerImageRendererContext`,
  `hasInteractiveAnswerFence`), `MarkdownImage` (workspace confinement and click-to-load remote
  images), task checkboxes, file citations, and `MessageResponseMarkdownBoundary` plain-text error
  fallback intact.
- **CJK bare URL normalization (`packages/ui/src/lib/markdownCjkBareUrl.ts`)**: `normalizeMarkdownCjkBareUrls`
  runs in `MessageResponse` before math normalization so bare `http(s)://` and `www.` URLs followed by CJK
  punctuation or CJK characters after emphasis markers (`*`, `_`, `~`) are delimited (`<url>` or
  `[url](http://url)`) without swallowing closing emphasis markers, while preserving fenced code blocks,
  4-space/tab indented code blocks, inline code spans, and Markdown link labels verbatim.
  The inline parser consumes complete HTTP and HTTPS autolinks as a single link. Only the URL is visible.
  Its angle delimiters stay out of the rendered text. Emphasis around an HTTP, HTTPS or normalized
  www link must retain underscores inside the label and path, with or without adjacent CJK punctuation.

### Desktop measurements for rows 3315 and 3316

Run the same fresh, 24-reply history and reduced-motion checks on source or pinned packaged Electron.
The default scripted stream fixes content and cadence. Setting both `ORVLET_REAL_PROVIDER_URL` and
`ORVLET_REAL_MODEL_ID` selects a local Chat Completions server for every turn in a disposable profile.
An observing loopback proxy forwards the requests and replies unchanged. Match each accepted turn to
its new desktop turn ID and a successful streamed exchange with the selected model. Retain counts and
digests without recording prompts or answers. Incomplete configuration or a missing reply fails the run.

Record the two results independently. Compare style recalculations and layout milliseconds per second
from composition through completion against fresh rates, with strict limits of 2 and 3 respectively.
For reveal, require more than 20 delay samples, a maximum delay of 250 ms and a page shift sum below
0.1 on each normal stream. Replay captured Latin and CJK paragraphs with the same width and typography.
Each plain paragraph must render pure CSS `display: inline` reveal spans with active `@starting-style`
opacity transitions and zero SVG masks (`svg[data-orvlet-reveal-mask]` absent). Glyph coordinates and
heights must stay completely unchanged throughout the opacity transition (`transitionMaxX === 0`,
`maxY === 0`, `maxGlyphHeightDelta === 0`, `wrappedHeight === plainHeight`), with wrapped-vs-unwrapped
horizontal quantization bounded within Blink's sub-pixel LayoutUnit ceiling (`maxX <= 0.5 px`). A
line-height change must produce a measurable difference. Reduced motion must bypass reveal spans. A
missing sample or failed control must remain visible in the row result.

### Formatted web addresses

When an HTTP or HTTPS autolink sits inside emphasis, strong text or strikethrough, punctuation
inside the address belongs to the link. Search for the matching formatting delimiter outside the
entire address, including when CJK normalization supplies its angle brackets. Keep source offsets
and surrounding punctuation intact.
