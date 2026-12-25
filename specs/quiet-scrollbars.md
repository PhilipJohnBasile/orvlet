# Quiet scrollbars

Ledger row 2116 (JetBrains ThinkRail; "reuse with notices": the component below is adapted from
`apps/web/src/components/QuietScrollArea.tsx` at revision `ebf5b9611c02aafb43cca936fe4e8d05d7f8997f`,
Apache-2.0, Copyright 2026 JetBrains s.r.o.; the file keeps its header and modification notice, and the
entry in `third-party/copied-components.json` and `THIRD-PARTY-NOTICES.md` records it).

Behaviour:

- A quiet scroll container has a transparent scrollbar thumb at rest. The thumb appears while the pointer is
  over the container, keyboard focus is inside it, a pointer is held on it, or it was scrolled within the last
  700 ms (touch contact counts as scrolling). The reveal is a `data-quiet-scroll-intent` attribute set by
  `useScrollIntent`; CSS (`.quiet-scroll-viewport` in `styles.css`, Orvlet-authored) reads it.
- `QuietScrollArea` also draws edge fade curtains only on directions that are clipped (top and bottom for the
  vertical axis; all four for `both`), measured from scroll position, size changes and child changes. Surfaces
  `sidebar`, `terminal` and `background` pick the matching color token so the curtain fades into the surface.
- `QuietScrollFrame` observes a third-party viewport (for example xterm) without adding a competing scroller.
- Forced colors keep the system scrollbar (`scrollbar-color: auto`, `ButtonText` thumb) and hide curtains;
  reduced motion removes the fades.
- Adoption, app wide: the global rules in `styles.css` make every native scrollbar thumb transparent at rest
  (forced colors keep the system scrollbar). `installGlobalQuietScroll` (`lib/globalQuietScroll.ts`, mounted once
  in `App`) sets `data-quiet-scroll-intent` on every scroll container that holds the pointer (all scrolling
  ancestors of the pointer target), holds focus inside it, has a pointer held on it, or scrolled in the last
  700 ms (touch contact counts as scrolling). Containers with `.quiet-scroll-viewport` keep their own owner
  (`useScrollIntent`). xterm and pptx scrollbars stay hidden as before.
- Edge curtains: `QuietScrollArea` / `QuietScrollFrame` draw them only on clipped directions. The sidebar
  task list keeps its mask; the terminal pane is wrapped in a `QuietScrollFrame` on `.xterm-viewport` with the
  terminal surface color. Other native scrollers get the transparent-at-rest reveal without curtains.

## Remaining

No pixel comparison. Curtains are drawn for the sidebar list (mask) and the terminal pane only; other
scrollers have no curtains.

## Executed

- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/quietScrollbars.row2116.test.tsx packages/ui/test/globalQuietScroll.row2116.test.ts`: 8 tests, 8 pass (component, stylesheet rules, document-wide hover/focus/held pointer/scroll grace/managed viewport/uninstall).
- `pnpm exec tsc -b packages/ui`: no errors.
- `node scripts/licenses.mjs notices` regenerated `THIRD-PARTY-NOTICES.md` and `third-party/inventory.json`; `node scripts/licenses.mjs check` passed.

## Not run

Real Electron rendering of the scrollbar, forced-colors mode on a real OS.

## Real-app run (second pass)

ROWS=2116 passes on the Settings page scroller: transparent at rest, visible on hover and scrolling, hidden after the grace.
