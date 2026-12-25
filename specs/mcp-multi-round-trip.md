# MCP Multi Round-Trip Requests (row 1964)

In the stateless era (`2026-07-28`, see [mcp-stateless-profile.md](mcp-stateless-profile.md)) a server
does not hold a stream open to ask for sampling or elicitation. It answers `tools/call` with
`resultType: "input_required"` carrying `inputRequests` (and optionally an opaque `requestState`), and
the client retries the same call with `inputResponses` and an echo of `requestState`. Owned by
`apps/orvlet-cli/packages/adapters` (`src/mcp/adapter-connection.ts`, `adapter-tools.ts`,
`mrtr.ts`).

## Product rules

- **Same path as elicitation.** Each `elicitation/create` entry of `inputRequests` is answered by the
  existing handler: `answerMcpElicitation` and the `McpElicitationRouter`. The user sees the same
  elicitation UI, schema validation and decline/cancel semantics as for a held-open request. Nothing
  new is shown to the model.
- **Approvals intact.** The retry is a leg of the original `McpAdapter.callTool`. Tool authorization,
  enabled/disabled filters, owner/lease routing and elicitation routing were decided once, before
  the first leg; a retry is never a new tool call and cannot widen what was approved.
- **Bounded.** At most `MCP_MRTR_MAX_ROUNDS` (5) rounds per call. The tool timeout is the budget of
  the whole flow (`maxTotalTimeout`), not of each leg. Exceeding the round cap fails the call with a
  message naming server, tool and cap.
- **Cancellable.** Aborting the call (user stop, turn abort, background-task stop) cancels the open
  elicitation and ends the flow; no further leg is sent and no late answer is sent.
- **Unsupported requests.** `inputRequests` of another kind (for example `sampling/createMessage`)
  are not answered; the call fails with the SDK error and nothing is sent back for them. Orvlet does
  not declare a sampling capability.
- **No hidden retries.** The only repetition is the retry with new `inputResponses`; a transport
  error on any leg ends the call.
- **Observability.** The existing `mcp.tool.call` log records the outcome; responses (user input) are
  never logged.

State ownership: the SDK `Client` owns the round loop and `requestState` echo; the adapter owns the
round cap and the elicitation routing; nothing is persisted.

## Acceptance scenario

A loopback HTTP fixture (stateless era) answers `tools/call`.

1. First leg `input_required` with an `elicitation/create` request and `requestState`; the elicitation
   handler of the call receives the message; the second `tools/call` carries `inputResponses` and the
   same `requestState` and gets a complete result, which the tool returns. No `initialize`.
2. Two successive input_required rounds are both answered (three legs).
3. A server that always asks again fails after exactly `MCP_MRTR_MAX_ROUNDS` retries with a rounds
   error.
4. Aborting while the elicitation is open ends the call; the fixture sees no further `tools/call`.
5. A user decline is sent as `{action: "decline"}` in `inputResponses`; a call without an elicitation
   handler is declined, not hung.
6. A `sampling/createMessage` request fails the call and the fixture sees no second leg.
