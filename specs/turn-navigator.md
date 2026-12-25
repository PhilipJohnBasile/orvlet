# Conversation turn navigator (row 2512)
`buildTurnNavigator` / `stepTurn` (packages/shared/src/turn-navigator.ts) give one entry per user turn (ordinal, 72-character label, tool-call count), a case-insensitive filter that keeps original ordinals, and clamped previous/next stepping.
Executed: `pnpm exec tsx --test packages/shared/test/turn-navigator.row2512.test.ts` -> 2 pass.
The visible navigator is `ConversationTurnNavigator` in `ConversationTimeline`; the real-app fixture below proves the list and the jump.

## Existing app navigator (audit, row 2512)
The app already has the navigator: `packages/ui/src/v4/ConversationTurnNavigator.tsx` (mounted at `ConversationTimeline.tsx:1804`,
one item per user turn with a hover preview) and `onJumpToQuery` scrolls the timeline to the chosen turn. Real-app fixture:
`tests/fixtures/turn-navigator-real-app.row2512.mjs` (12 scripted turns, click the first item while
the first prompt is off-screen, the first turn is visible at y=190.5). Executed 2026-11-02 in the
fixture queue (run `20261102151807-turn-navigator-real-app.row2512-b0785d`, passed 45 s); receipt
`docs/parity-workstreams/receipts/w48-20261030/2512/`.
