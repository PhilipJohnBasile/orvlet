# System One tournament narrowing (row 2402)

`POST /v1/systemone/tournament` picks the best of 2 to 512 named options when System One's 26-option limit (specs/orvlet-system-one.md) is too small. It is a layer over System One: every
round scores balanced groups with the same scorer and prompt, so no new model path exists. Loopback only, like `/v1/systemone`; it is not on the LAN gateway.

Request: `{model, state, instructions, criteria: {key: description|null, ...}, group_size?, advance?, min_confidence?, scoring?}`. `group_size` is 3 to 26 (default 12),
`advance` 1 to `group_size - 1` (default 2), `min_confidence` 0 to 1 (default 0.5), `scoring` the same optional `"batched_candidate_logits"`. 64 KiB of text. Option order is the
tie-break order throughout. More than 64 groups in a round (512 options need `group_size >= 8`) is refused.

Rounds: while more than `group_size` candidates remain, split them (in original order) into balanced groups (sizes differ by at most one, never a single candidate) and score each group
as one System One `choice` question. A group keeps its `advance` most probable members. **Confidence gate:** if a group's confidence (System One's entropy-based figure over the group)
is below `min_confidence`, the model is unsure there, so the group keeps twice as many members (`2 * advance`, but never all of them), and the round is counted in `low_confidence_groups`.
Every round removes at least one candidate per group, so it ends; at most 32 rounds. The survivors, in original order, are scored once as the final group.

Response: `{model, winner, probabilities (final group), confidence, confident (final confidence >= min_confidence), tournament: {candidates, group_size, advance, min_confidence,
scored_groups, finalists, rounds: [{round, groups, candidates, survivors, low_confidence_groups}]}, usage, orvlet: {method, calibration: "uncalibrated"}}`. Probabilities are the model's
over the finalists only, not over all options; a high `confident` is not a claim of correctness. A failed round fails the request with no partial result. Cancellation stops between rounds.

Cost: about `n / (group_size - advance)` group scores in all, against `n / group_size` groups for one exhaustive pass that could not exist (26-option limit) and `n` single-candidate
sequence scores otherwise.
