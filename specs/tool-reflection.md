# Reflective recovery from noisy tool feedback (row 1985)

After a batch of tool results the agent loop can add one short, structured reflection to the next
model request when a result failed or looks noisy. Owned by `apps/orvlet-cli/packages/core`
(`src/runtime/methods/tool-reflection.ts`, runtime-only switch `AgentRuntimeConfig.toolReflection.enabled`, on by default, called from `turn-tool-result-commit.ts`; reminder source
`tool_reflection`). Applies to every tool whose handler actually started; quiet success of shell and file tools is
normal, so emptiness and shape are judged for MCP tools (`mcp__` prefix) only.

## Product rules

- **Triggers.** Per executed result, in this order: `error` (the result is an error, as
  `isErrorForToolResult` decides), `empty` (MCP tools only; success with no text, `[]`, `{}`, `null`, or only empty
  content blocks), `malformed` (MCP tools only; text that starts with `{` or `[` but is not valid JSON, i.e. truncated
  or garbled), `contradictory` (any tool; structured output, or for MCP tools JSON text, that reports success and an error together, such as
  `success: true` with a non-empty `error`, or `ok: true` with `isError: true`). Anything else is
  clean and never triggers.
- **Excluded.** Results of calls that never started, user denials and permission failures,
  cancellations and aborts, unknown tools and invalid input rejected before execution: reflecting on
  those would second-guess the user or the host. A turn that is aborted adds nothing.
- **Content.** Three labelled lines: `What failed` (tool name and the trigger kind), `Likely cause`
  and `Next attempt`, both from a fixed table per kind. It never quotes tool output, arguments or
  error text: that text is untrusted and the reminder is trusted guidance. The tool name is included
  only when it is made of `[A-Za-z0-9_.:-]`.
- **One per batch.** A batch with several noisy results gets one reflection naming up to three tools.
  Clean batches add nothing.
- **Bounded.** At most `TOOL_REFLECTION_MAX_PER_TURN` (3) reflections per turn; the count lives in
  the turn's loop state and a new turn starts at zero. A result id is considered once.
- **Delivery.** A per-request reminder (`tool_reflection`, same channel as `model_anomaly`) joins the
  turn's next model request. Permissions, approvals, tool visibility and sampling are untouched.
- **Measurement.** `reflectionRecoveryRate` in the fixture harness (core test) runs a fixed MCP task
  set with injected noisy feedback through the real runtime with a scripted model, once with the
  reflection step disabled and once enabled, and reports `recovered / total`. The scripted model
  adopts the reflection's next-attempt hint; it demonstrates the loop wiring and the metric, not the
  recovery of a real model.

State ownership: the turn loop state owns the reflection count and the seen result ids; nothing is
persisted beyond the reminder entry in the turn's request history.

## Acceptance scenario

1. Each of the four noise kinds yields a reflection with the three labelled lines; clean results,
   excluded errors and un-started calls yield none.
2. The reflection never contains tool output or error text.
3. A fourth noisy batch in one turn gets no reflection; a fresh turn state gets one again.
4. A batch of three failed tools yields one reflection naming all three.
5. Through the real runtime with a scripted model and a loopback MCP fixture (noisy first answers),
   the second model request contains the reflection and the first, clean request does not.
6. Over the 8-task fixture set, recovery with reflection is higher than without; both rates are
   asserted exactly.
