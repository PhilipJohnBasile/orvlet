# Automatic model routing by task difficulty (row 2565)

A routing mode picks one of the user's installed and configured models for each request from that request's difficulty, offers Standard, High and Max effort tiers, and the Request inspector shows which model answered and why.

- Setting: the task's routing setting (`TaskRouting.autoRouting`, specs/model-routing-and-review-loops.md) carries `{ tier: "standard" | "high" | "max" }`. Absent means off. It is edited in the composer's Routing and review dialog ("Automatic model routing") and stored by the owning agent like every other routing part.
- Difficulty: read from the request itself — length and line count, code blocks, words that name design or deep-analysis work, plan mode, three or more attachments, twenty or more offered tools. Score 0 is simple, 1–2 moderate, 3 or more hard. Deterministic for the same text and mode.
- Candidates: the models the agent's catalog offers, excluding disabled ones. Only ids that state a size are ranked (`Qwen3-8B` → 8, `Qwen3-1.7B` → 1.7, `Llama-3.1-70B` → 70); ties go to the larger context window. Fewer than two sized models leaves the session's model in place with a logged reason; the router never invents a model.
- Tier: Standard picks the smallest model for a simple request, the middle one for moderate and the largest for hard. High starts at the middle and goes to the largest. Max always picks the largest.
- Effort: the tier also sets the reasoning level when the model declares levels, from least to most: Standard the lowest, High the middle, Max the highest. The level is part of the selection, so the request carries it like a level the user picked. A model that declares no levels is routed by size alone and the reason says so.
- Per request: the routing runs at the start of each ordinary user turn, after lead/task routing and predictive routing, and before the first model request of the turn. A manual model pick in that turn wins; execution-scoped models, subagents, workflow children and nested children never route. The decision never fails the turn: a problem keeps the session's model and is logged.
- Record: the decision (`tier`, `difficulty`, `model`, optional `reasoningLevel`, `reason`, `signals`, `candidates`) travels with every model request of that turn in the invocation context, and the agent writes it into the last-model-request record as `routing`.
- Request inspector: `packages/ui/src/session-diagnostics/RequestRouting.tsx` shows the chosen model, the effort tier and reasoning level, the difficulty and the number of ranked models, and the reason sentence. It is absent for a request that was not routed.
- Modules: `packages/shared/src/auto-routing.ts` (pure), `apps/orvlet-cli/packages/core/src/runtime/auto-routing.ts` (runtime turn), `packages/ui/src/v4/composer/taskRoutingForm.ts` and `V4ComposerRoutingControl.tsx` (setting), `packages/ui/src/session-diagnostics/RequestRouting.tsx` (inspector).

## Executed

- `pnpm exec tsx --test packages/shared/test/auto-routing.row2565.test.ts` — 7/7 (size reading, difficulty, tier positions, reasoning levels, routing, two-model requirement, description and comparison).
- Real run 2026-11-04: `docs/parity-workstreams/receipts/row2565-20261104-l3/receipt.json` — `tests/fixtures/auto-routing-real-models.row2565.mjs` in the real Electron app, two real local GGUF models (Qwen3-8B and Qwen3-1.7B) served by llama-server; 5/5 checks: an easy request and a hard request routed to different models, and the Request inspector showed the model, tier and reason. The fixture's hard prompt also scores as a larger task (`specs/large-task-from-chat.md`), so the composer shows its offer first; the fixture picks **Answer directly**, which sends the text unchanged. Earlier 4/5 runs never sent the hard turn (the offer was left open), so the inspector correctly still showed the easy request.

## Not run

- No cloud model was routed (offline Mac).
- Difficulty is a text heuristic, not a trained classifier; the shadow escalation classifier (row 1717) is separate.
