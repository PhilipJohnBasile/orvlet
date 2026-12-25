# Reasoning memory keeps the prompt cache valid (row 2140)

Ledger row 2140 (Kapitsa `src/engine/reasoning_memory.h`): *when an agent client resends an assistant
turn without its reasoning, the engine restores the reasoning it generated for that turn so the next
request reuses the cached prefix instead of re-prefilling, shown by cached-token counts on a 3-turn
Qwen3.6 tool conversation.*

## What the row needs

A chat template decides whether an assistant turn's thinking is part of the history: Flint's writes
`reasoning_content` into the turn, Qwen3's MLX template drops it. Clients differ the same way — Orvlet's
own agent sends `reasoning_content` back, most generic OpenAI-compatible clients strip it. The same
conversation therefore renders two different prompts, and because prompt reuse only keeps the chunks
both renders share (`fixed-boundary-v4`), the stripped render stops at the first assistant turn:
every later turn re-prefills from there. Kapitsa's answer is a *reasoning memory*: the engine knows
what it generated, so it renders the turn the way it rendered it before.

## Rule

`NativeReasoningMemory` (engine, in memory only):

- **Record.** Every completed turn that produced reasoning records `(partition, model, answer text,
  tool calls) → reasoning`. The key is a NUL-joined tuple; it is never logged, returned or written to
  disk. 256 turns are kept, oldest dropped first, and a repeated key replaces its entry. `reset()`
  clears it (tests, and nothing in production).
- **Restore.** Before rendering, every assistant message whose reasoning is absent or empty and whose
  key matches gets the remembered reasoning. A message that already carries reasoning, a message the
  store never saw, and every non-assistant message are unchanged and in order.
- Applied in **both** renderers: `NativeChatInput.userInput` (MLX, which is also the idle prefill's
  renderer, so the idle warm and the real follow-up agree) and `NativeChatInput.ggufBody`, which now
  writes `reasoning_content` for an assistant turn when it has one (a template that reads it renders
  it; one that does not ignores it).
- The partition is the request's own (`prompt_cache_key`/`cache_salt`), so one chat's reasoning never
  fills another chat's turn, and the model id is part of the key so a load swap cannot cross-fill.

## Acceptance

`Tests/OrvletEngineTests/NativeReasoningMemoryRow2140Tests.swift`

1. Without weights: record then restore fills only the assistant turn that arrived without reasoning;
   an explicit reasoning is preserved verbatim; another partition, another model, changed answer text
   or changed tool calls do not match; the store keeps at most 256 entries and drops the oldest; a
   turn without reasoning records nothing.
2. With `ORVLET_ENGINE_TEST_FLINT_FOLDER` (Flint int4, local, never downloaded) over the real HTTP
   engine with prompt reuse on and thinking on:
   - turn 1 returns reasoning; turn 2 resends the assistant turn **without** it and reports the same
     `prompt_tokens` as the same turn sent **with** the reasoning — the restored render is the render;
   - turn 3 resends the whole history without reasoning: with the memory it reports cached tokens up
     to turn 2's prompt; after `NativeReasoningMemory.reset()` the same request loses the prefix from
     the first assistant turn and re-prefills it.

## Limits

- In memory only and per engine process: after a restart the first follow-up of a stripped
  conversation falls back to a cold prefill until its turns are recorded again. (The cold prompt-cache
  tier keeps tokens, not the reasoning text; the client is the owner of what it sends.)
- Only the *same* answer text maps to its reasoning. A client that rewrites or truncates an assistant
  turn (a summariser, a role merge) does not match and renders what it sent, as before.
- A model whose template does not render historical reasoning is unaffected (its renders were already
  identical); the row's own model, **Qwen3.6-35B-A3B**, is not on this Mac, so the real proof uses
  Flint — the engine's only local checkpoint whose template consumes `reasoning_content`.
- The row's "3-turn tool conversation" is proven as a 3-turn conversation; a Flint tool round trip on
  the same memory is not part of the measurement (the memory keys on tool calls too, and that path is
  unit-tested).
