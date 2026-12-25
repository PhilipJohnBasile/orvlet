# Sticky activity breadcrumb and chat reading settings (row 2085, ThinkRail parity)

Two pure models, both clean-room:

- `packages/ui/src/v4/activityBreadcrumb.ts`: while the top of the transcript is inside an expanded activity,
  thinking or tool fold whose header has scrolled off, `resolveBreadcrumb` returns the enclosing path
  (outermost first) for a one-line sticky label; a click folds the innermost fold (`foldTargetForClick`).
- `packages/ui/src/v4/chatReadingSettings.ts`: message order (oldest or newest first), composer size and a
  reading width with Fit to pane (`readingWidthCh: null`). `normalizeChatReadingSettings` validates stored
  values and falls back per field, so a bad value never resets the others.

Not yet done: measuring fold offsets from the turn work-history DOM and the tanstack virtualizer, rendering
the sticky bar, persisting the settings, and the settings UI. This row is models only.

Executed: `tsx --test packages/ui/test/chatReadingSettings.row2085.test.ts`. Not run: Electron.

## Wiring (second pass)

The chat layout menu (`ChatReadingMenuSection`) sets message order, composer size, reading width (default, three
widths, Fit to pane) and streaming follow (continuous or window steps with trigger and settle choices); values
persist in `chatReadingStore` (localStorage). Width applies through `html[data-chat-reading-width]`, composer
size through `--composer-min-h/--composer-max-h`. Newest first renders the turns reversed and non-virtualized with
the live turn at the top; following means staying at the top, and older history loads near the bottom. The sticky
breadcrumb (`useActivityBreadcrumb`) reads open `[data-slot="collapsible"]` folds in the transcript and folds
the innermost one on click.

Executed: `packages/ui/test/chatReadingSettings.row2085.test.ts` and the real Electron run
`thinkrail-chat-real-app-2.row2044.mjs` (breadcrumb, composer size, width, newest first).
