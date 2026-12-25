# Elicit-versus-train pre-flight (row 2807)

Model Studio (`specs/standalone-desktop.md` applies: local-first, no network beyond the user's own endpoints).

## Behaviour

`orvlet_preflight.py` scores the same held-out prompts greedily and offline three ways with one loaded model: the bare prompt, the prompt with a canon (instructions and worked examples), and the canon with a verify-and-repair loop (a regular-expression rule the answer must match; a rejected answer is asked for again with the reason). Nothing is trained; the Studio panel shows the scores beside the planned fine-tune cost (row 2808) with advice on whether prompting is enough.

**Past checks** reads the Main-owned preflight store for the selected model. A user can open a
saved comparison and see the recorded decision without rerunning inference. Decision changes use
the selected saved record's exact ID, and the panel acknowledges them only after Main confirms.
A model change discards the displayed comparison and any pending UI result.

## Verification

tests/studio-preflight-row2807.test.ts; real app run `app-part1/`; worker run `row2807/real-run.json`.

## Not run

- Fine-tune scores are not measured by the pre-flight itself (cost only).
