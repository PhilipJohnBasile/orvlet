# MCP protocol-revision negotiation and call timeouts (ledger row 2649)

The MCP client offers its newest protocol revision in `initialize`. A server that answers with an older
revision it supports (for example `2024-11-05` or `2025-03-26`) is used at that revision; a revision the
client does not support is refused and the server is not marked connected. A tool call that gets no answer
within `toolTimeoutMs` (else `timeoutMs`, default 30 s) is abandoned and fails with
`MCP tool <server>/<tool> timed out after <n>ms`, which is the tool error the model reads
(`adapter-tools.ts`, specs/mcp-tool-filters-and-timeouts.md, specs/mcp-tool-progress.md). No code change was
needed; this row records the proof.

## Executed
- `pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-protocol-negotiation-row2649.test.ts`:
  4 tests, real adapter and real stdio server (old revisions connect, list tools and run a call; an unsupported
  revision is refused; a hung call times out at 700 ms).

## Not run
- A real third-party server that only speaks an old revision (the fixture forces the revision it answers with).
