---
name: orvlet-react-performance
description: Orvlet's own React and Next.js performance guidance. Use when writing, reviewing, or refactoring React components, Next.js pages, data fetching, bundle layout, or render performance. Triggers on slow renders, waterfall requests, oversized bundles, list jank, and unnecessary re-renders.
metadata:
  author: orvlet
  version: "1.0.0"
---

# React performance, Orvlet's notes

Practical rules for keeping a React or Next.js surface fast. They are ordered by the usual impact:
network shape first, then how much code ships, then how often React renders, then micro work.

## 1. Fix request waterfalls before anything else

- Fetch what a screen needs as early and as broadly as possible. Sequential awaits where the second
  request does not depend on the first turn one round trip into several.
- Start independent requests together (`Promise.all`, parallel route handlers); keep serial only a
  dependency that genuinely needs the earlier value.
- Hoist data checks out of loops, and decide "cheap condition first" before awaiting.
- Stream or defer what is below the fold instead of blocking the first paint on it.
- A Suspense boundary is a loading contract: put it around the slow part, not around the page.

## 2. Ship less JavaScript

- Import the specific module, not the barrel, when the barrel drags in the world
  (`import { x } from "pkg/x"` over `import { x } from "pkg"` if the package is not tree-shakeable).
- Keep server-only code out of client bundles; a single stray import can pull a database client into
  the browser.
- Lazy-load heavy, interaction-only widgets (editors, charts, media players) at the moment the user
  needs them, with a visible fallback.
- Preload a route or chunk on intent (hover/focus) rather than eagerly everywhere.
- Conditional bundles are a smell: prefer one shell plus lazy islands over two nearly identical bundles.
- Check a dependency's real size before adding it; a convenience helper is rarely worth 100 KB.

## 3. Render less often

- Derive display state during render from props/state instead of copying it into state and syncing
  with an effect.
- An effect that only computes a value is a render bug: compute it where it is used.
- Memoize expensive children when the parent re-renders often and the props are stable; do not wrap
  everything by reflex.
- Keep component definitions at module scope. A component declared inside another component remounts
  its whole subtree on every parent render and loses state.
- `useCallback`/`useMemo` are for identity-sensitive dependencies (effects, memo children, subscriptions),
  not decoration.
- Prefer uncontrolled or locally controlled inputs for high-frequency typing; lift state only when a
  sibling truly needs it.
- Batch related state updates; avoid a state write per item in a loop when one reducer update is enough.

## 4. Lists and tables

- Stable keys: use an id from the data, never the array index for reorderable rows.
- Virtualize long lists; render a window, not thousands of rows.
- Avoid inline object/array props on list items when the item is memoized; pass primitives.
- Do the cheap length check first and skip mapping empty data.

## 5. Data and caching

- Cache by a stable key, invalidate on the write that changes it, and never cache credentials or
  user-specific payloads in a shared layer.
- Keep client caches small and bounded; an unbounded map is a leak with extra steps.
- Deduplicate in-flight requests for the same key so two components do not fetch the same thing twice.
- Persist only what must survive a reload; prefer refetching fast, correct data over stale copies.

## 6. Media and layout

- Reserve dimensions for images and embeds so layout does not jump; lazy-load offscreen images.
- Prefer `content-visibility: auto` or equivalent for long static sections before reaching for JS.
- Avoid layout thrash: read measurements together, then write styles together.
- Animate transform/opacity, not layout properties, and keep per-frame JS out of scroll handlers.

## 7. Measure before optimizing

- Profile the real interaction with React DevTools (why did this render?) and the browser performance
  panel; fix the measured hotspot, not a guess.
- Add a regression check for interface changes: a focused test that the slow path still renders and
  the debounce/throttle still holds.
- Re-measure after the change and keep the number in the change description. An unmeasured rewrite is
  a coin flip.
