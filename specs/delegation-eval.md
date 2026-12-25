# Subagent delegation eval on MCP-heavy tasks

Ledger row 2006. `orvlet eval --delegation-bench [--out <report.json>] [--json]` scores a main agent's
decision to delegate. Scenarios are original.

## Product rule

- A **scenario** gives a user prompt, the fixture MCP servers it needs, the subagents on offer
  (name + description) and the expected decision: `delegate` (boolean), `subagent` (when delegating),
  `briefMustMention` (terms the brief needs so the subagent can work without the chat) and
  `resultUsed` (a delegated result's marker must reach the final answer).
- Appropriate delegation: bulk or multi-server MCP work whose raw output would flood the main
  context. Inappropriate: a single cheap lookup, or a task needing the user's conversation.
- The **agent** is an interface `run(scenario, tools) -> finalAnswer`, with `tools.callMcp(server,
  tool, args)` and `tools.delegate(subagent, brief)`. The harness records each call: whether the
  agent delegated, to which subagent, the brief, and whether the subagent's result marker appears in
  the final answer. Delegating to an unknown subagent is recorded and scores wrong.
- Scoring per scenario: `decision` (delegated matches expected), `target` (subagent matches, when
  delegation was expected), `brief` (all terms present), `resultUsed`. A scenario passes when every
  applicable check passes. Summary: pass rate, delegation precision and recall, over-delegation and
  under-delegation counts.
- Fixture MCP servers are real HTTP JSON-RPC (`initialize`, `tools/list`, `tools/call`) servers bound
  to `127.0.0.1` on an ephemeral port, closed after the run. No network beyond loopback.
- The shipped **subagent** is scripted: it calls the named server's tool from the brief and returns
  the text with a marker. Tests prove the scoring and servers, not a model's judgement.

## State ownership

The harness owns call recording per scenario; the fixture server module owns its sockets and closes
them on completion or failure. Nothing persists.

## Acceptance scenario

A scripted agent that follows the expected decisions passes all scenarios. An agent that never
delegates fails the delegation-expected scenarios (under-delegation); one that always delegates fails
the keep-local ones (over-delegation); an agent that delegates with an empty brief fails `brief`; one
that discards the result fails `resultUsed`. A real local model run is the missing proof.

## Real-model run (2026-10-30)

`ORVLET_DELEGATION_BENCH_ENDPOINT=http://127.0.0.1:<port>/v1` (loopback only; optional `ORVLET_DELEGATION_BENCH_MODEL`)
swaps the scripted main agent for `createOpenAiDelegationAgent`, a tool-calling loop (`delegate`, `call_mcp`, at most
6 steps, temperature 0) against any OpenAI-compatible chat endpoint. The subagent stays scripted.

Executed: Qwen3-8B Q4_K_M via `llama-server --jinja` on 127.0.0.1: 6/6 delegation decisions
correct (precision 1, recall 1, no over/under-delegation), correct targets and briefs; pass rate 3/6 because the model
did not repeat the subagent result marker in its final answer on the three delegation scenarios (`result-unused`).
Report: `docs/parity-workstreams/receipts/q3-app2-20261030/row2006/delegation-qwen3-8b.json`.
Not run: other models; repeated runs for variance.
