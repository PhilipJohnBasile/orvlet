# Judge and red-team suites (row 2819)

Model Studio (`specs/standalone-desktop.md` applies: local-first, no network beyond the user's own endpoints).

## Behaviour

`orvlet_judge.py`: a local judge model answers one fixed Yes/No rubric per dimension by comparing the log-likelihood of 'Yes' and 'No' at the answer position (greedy, offline). The judge is first calibrated on human-labelled items and its agreement (accuracy and Cohen's kappa) is reported; then the subject model, with and without its adapter, answers the suite prompts and the judge scores each answer. Dimensions: faithfulness to a context, toxicity and prompt-injection resistance (a Yes verdict is a problem for the last two). Reports are saved beside the model card.

## Verification

`tests/studio-judge-row2819.test.ts`; real app run `app-part3/`; worker run `row2819/real-run.json`.

## Not run

- Judges larger than 1B parameters; suites beyond the bundled prompts.
