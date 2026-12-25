# Prompt cache sharing between parallel subagents

Parallel subagents of one task that run the same agent type send the same prompt prefix: the same
system blocks (CLI prefix, the agent prompt, subagent notes, environment, instructions, date,
skills) and the same tool definitions; only their task prompt differs. This spec makes sure that
prefix is evaluated once and read from the prompt cache by every sibling, on every kind of provider
cache Orvlet talks to, instead of each sibling paying for it again.

This extends "Prompt cache keys" in `specs/provider-neutral-models.md`.

## How each cache is shared

| Provider cache | How siblings share it |
| --- | --- |
| Content-addressed prefix caches (Anthropic Messages `cache_control`, OpenAI and most OpenAI-compatible servers' automatic prefix caching, vMLX) | The subagent context builder marks every system block with an ephemeral cache breakpoint and keeps the blocks identical at every stage (`SubagentContextBuilder`), and siblings get identical tool lists. Nothing else is needed; the prefix is the same bytes. |
| Keyed cache partitions (`api.promptCacheKey: "prompt_cache_key"`: the Orvlet Engine, oMLX, mlx-serve, OpenAI Responses) | Siblings send the **same key**: the family key (below). Before, each subagent had its own key, so a sibling never looked in the partition where the first sibling's prefix was kept (and OpenAI routed siblings apart). |
| Slot caches (`llama-cpp-slot`) and session affinity (`mtplx-session-header`) | Unchanged: each subagent keeps its own key. A shared slot or session would make parallel siblings wait for each other (llama.cpp serves one request per slot), which costs more than the prefix it saves. |

## The family key

- Every child session of a task (a subagent started by `Agent`, a `TeamDispatch` worker) carries a
  runtime-only **prompt cache family scope**: the parent session id and the child's agent type
  (`<parentSessionId>\u0000subagent\u0000<agentType>`). It is set by the runtime invocation layer
  (`withRuntimeInvocationLayer`) next to the per-session scope and never sent as is.
- The adapter derives two keys the same way as today (`orvlet-` + 32 hex characters of a SHA-256):
  the session key from the session scope and the family key from the family scope. For
  `prompt_cache_key` providers the request carries the family key when there is one, otherwise the
  session key; every other mode uses the session key. As today, only requests that share the
  conversation's prefix (agent steps and context compaction) use the shared key; requests of other
  purposes (titles, memory extraction, commit messages) keep their purpose-specific session keys.
- Main sessions, workflow actors and automations have no family scope and behave exactly as before.
- Different agent types of one task, and the same agent type in two tasks, never share a key.
- The key reveals nothing: it is a hash, the same for the siblings, and different from the
  parent's key.

## Observing it

- The request inspector (`specs/request-inspector.md`) shows the `prompt_cache_key` of each request,
  and each request's usage records `cacheReadInputTokens` when the provider reports cached tokens,
  so a sibling's cache reads appear in the task's usage and the subagent's footer as for any request.

## Forked subagents

A profile with `fork: true` runs its subagent as a fork of the task: the child's requests start with
the parent's last agent-step request (system messages, tool definitions and conversation), and on
`prompt_cache_key` providers the child carries the parent's own key. Slot and session providers keep
the child's own key. See `specs/forked-subagents.md`.

## Each subagent's own session key

A subagent that inherits its parent's model wraps the parent's already-layered model. The inner
(parent's) runtime layer used to overwrite the child's cache scopes, so such a child sent the
parent's session key: on `llama-cpp-slot` and `mtplx-session-header` providers it took the parent's
slot or session, against the rule above. A runtime layer now leaves the cache scopes alone when the
context already has one: only runtime layers set them, so a scope already present belongs to the
runtime making the call (`runtime/methods/runtime-model.ts`).

## Verification

- `tests/agent-layer-aids.test.ts` ("prompt cache keys are sent only as the provider's runtime
  declares"): with a family scope, `prompt_cache_key` providers receive the family key and slot and
  session-header providers the session key; without one, nothing changes.
- `apps/orvlet-cli/packages/bootstrap/test/v4-subagent-cache-sharing.test.ts`: the real protocol
  agent with a scripted OpenAI-compatible model on 127.0.0.1 declaring `prompt_cache_key`: the task
  starts two background `general-purpose` subagents and one `Explore` subagent; the two siblings'
  first requests carry the same key and byte-identical system messages and tools, and the `Explore`
  child and the parent carry other keys.
- `apps/orvlet-cli/packages/bootstrap/test/v4-forked-subagent.test.ts` ("a profile without fork:
  true is unchanged"): on a `llama-cpp-slot` provider an ordinary subagent's `id_slot` differs from
  the parent's.
