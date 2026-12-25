# Bold-lead teaser on collapsed thinking blocks (row 2104, ThinkRail parity)

A collapsed, finished reasoning block whose first non-empty line starts with a bold phrase (`**...**` or
`__...__`) shows that phrase in the header (`resolveReasoningBoldLead` in
`packages/ui/src/components/ai-elements/reasoning.tsx`) in place of the generic "Thought" label. It truncates
at 24 characters before the duration metadata, which is kept. While streaming, and once the block is
expanded, the normal label returns. A block with no bold lead is unchanged.

Executed: `tsx --test packages/ui/test/reasoningBoldLead.row2104.test.ts` and `pnpm typecheck`.
Not run: a visual check in Electron.
