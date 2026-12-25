# provider-tool-rounds

Splits single-response multi-round outputs produced by server-executed provider built-in tools
(such as `analyze_image` and `webReader`) into ordered rounds, drives tool-card events and
stream-ordered persistence, and builds replayable history entries that stay identical across live
execution and cold resume.

## Flow

```text
model-stream-request: tool_call(providerExecuted) -> close current reasoning/text into a round
                       -> persistProviderToolRoundContent (reasoning/text parts)
                       -> startProviderToolCard (ToolCallScheduled -> ToolCallStarted)
                       provider_tool_result -> finishProviderToolCard (tool part + ToolCallResult)
commit (success/cancel): buildAssistantEntries / createProviderToolRoundEntries
                       -> per-round assistant(content, [toolCall]) + tool(result) before final round
cold resume: session-history-hydrator splits rounds by `isProviderExecutedToolPartMetadata`
```

## Invariants

- Server-executed calls are displayed, persisted, and replayed, never scheduled locally.
- Each round owns only its own reasoning and text blocks; rounds never merge text across tool
  boundaries.
- Unfinished rounds at stream completion, failure, or cancellation are settled via
  `settleUnfinishedProviderToolCards` with an error tool part and terminal `ToolCallResult`.
- Persisted provider-executed tool parts carry `metadata.providerExecuted: true` and their
  `blockIndex` so live commit and cold resume produce identical replay sequences.
- Every assistant entry split from one persisted assistant message shares
  `compactGroupKey = messageId` so compaction rounds align with database message boundaries.
- Multi-round responses omit `tokens` on their assistant entries so aggregate server-side usage is
  never used as a context-window estimation anchor.
