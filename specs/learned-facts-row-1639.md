# Learned facts with leak checks and per-fact rollback

Status: research-level feature contract for parity row 1639. It builds on trained LoRA adapters
(`specs/train-and-export.md`), engine adapter loading and stacking (rows 1107, 1341) and the training
worker. Upstream comparator: TensorFold v1.0.3 "Sliding Weights" rewrites a served model's output
projection in place and has no undo. Orvlet never edits the base weights and can remove any single
fact.

## Behavior

A user approves a fact as four pieces of text: a **statement** ("Your sister Maren lives in Tromso."),
the **question** it answers, a short **answer** ("Tromso") and exactly **three check questions** phrased
differently from the question. Orvlet then:

1. trains a small LoRA adapter for that fact alone, against the unchanged base model;
2. composes it with the adapters of the facts already learned for that model;
3. checks the composition: every check question of the new fact must be answered with its answer, every
   previously learned fact must still be recalled, and every **neighbouring probe** question must get
   exactly the answer the base model gave when the bank was created;
4. keeps the fact only if all checks pass; otherwise the fact is **rejected** with the reasons and the
   changed probes, and nothing the model serves changes.

Removing a fact rebuilds the composition without it. With no facts left, the model is the base model.

### Bank

Per base model, a bank folder holds `bank.json` and one folder per learned fact
(`facts/<factId>/adapters.safetensors`). `bank.json` records the protocol version, the base model's
weight digests, the fixed recipe, the neighbouring probes and anchor questions with the base model's
answers, the learned facts (text, rank, adapter SHA-256, base check answers, training losses, the
learn check's probe results) and the rejected facts (reasons and changed probes, no adapter kept).
Writes are atomic (temporary file and rename). A bank refuses a model whose weight digests differ.

- **Probes** are fixed questions near the facts' subjects and general knowledge. They are never trained
  on. They are the leak test. When the bank is created the worker records each probe's base answer and
  the base model's probability of its own first answer token; a probe is **decisive** when that
  probability is at least 0.8. A near-tie flips under any small weight change, so it cannot tell a leak
  from noise (measured: the probes that flipped under every tuning recipe had first-token probabilities
  of 0.37 to 0.76).
- **Anchors** are different fixed questions whose base answers are trained alongside each fact
  (self-distillation replay), so that a fact's adapter learns to leave other answers alone. Probe and
  anchor questions must be disjoint, and anchors are on topics far from the probes: anchors close to a
  probe (another capital, a sibling, a sum) were measured to teach the probes their answer format.

### Training one fact

The recipe is fixed per bank so the composition is exact: LoRA rank 4, scale 4, no dropout, the last 8
transformer blocks, key `mlp.down_proj`, Adam at 1e-4, 100 steps, batch 1, seed derived from the
fact id. The early stop (stop once all four trained phrasings of the question are answered with the
answer) is off: measured on the 3B model on 2026-11-02 it stopped at 20 steps and left one held-out
check question unanswered, while the full 100 steps recalled all three with no decisive probe change.
Examples are the question in four fixed phrasings, two statement prompts, each answered with the
statement, plus every anchor with its base answer. The loss covers answer tokens only. The check
questions are never trained on (`validate_fact` refuses a check question that repeats a trained
phrasing). The recipe was chosen on tuning facts only; see the receipt.

### Composition

For each adapted layer, the composed `lora_a` is the facts' `lora_a` side by side and `lora_b` their
`lora_b` stacked, at the common scale. `x·A·B` then equals the sum of the per-fact updates exactly, so
removing a fact removes exactly its contribution. The served adapter is written to
`{dataRoot}/adapters/learned-facts-<model>/` with `adapter_config.json` (rank = sum of fact ranks) and a
`.orvlet-adapter.json` record (`format: "orvlet.adapter"`, base catalog id, adapter SHA-256, the learned
fact ids), so the Orvlet Engine loads it like any trained adapter (one adapter, no stack limit). Removing
the last fact deletes the served adapter.

### Checks

- Answers are greedy, at most 24 new tokens, with the model's chat template.
- Recall: the normalised answer (NFKC, case folded, punctuation removed, first line) contains the fact's
  normalised answer as whole words.
- Probe stability: a decisive probe keeps its answer when the first normalised word of its answer,
  ignoring a leading article or possessive determiner, equals the base answer's ("Berlin." and
  "Berlin is the capital." agree, "Aunt." and "Your aunt." agree; "Lyon." and "Paris." do not). Changed
  non-decisive probes are reported (`nonDecisiveChanged`) but do not reject.
- Answer spread: no probe answer (decisive or not) may contain the fact's answer unless the base answer
  already did.
- Rejection reasons: `not-recalled`, `leak-probe-changed`, `leak-answer-spread`,
  `interferes-with-learned-facts`. Thresholds: zero changed decisive probes, zero spread, all three check
  questions recalled. Round 1 compared whole normalised answers and stopped early on the plain question
  only; its confirmation run failed and is kept in the receipt; the round 2 rules above were fixed on the
  tuning facts before the round 2 confirmation facts were run.
- **Clean single removal (2026-10-20).** A candidate that passes the checks above is kept only if
  removing any one fact of the new set would be clean. For every fact F of the set, the worker installs
  the composition of the other facts (exactly what `remove F` would serve) and requires: (a) F is
  forgotten — no check answer of F contains F's answer unless F's base check answer did; (b) nothing
  spills onto F's questions — no check answer of F contains another kept fact's answer unless F's base
  check answer did; (c) every other fact is still recalled on all three check questions. (a) or (b)
  failing rejects with `removal-spill`, (c) with `removal-loses-recall`; the learn result lists every
  `removalChecks` entry. This closes the measured round 2 gap: with two facts learned, removing one left
  the other fact's adapter answering a removed fact's check question with its own answer ("Your bike's
  name is Mrs Okafor."). Exact equality of free-form answers with the base answers is reported
  (`checkAnswersRestored`) but cannot be required: measured on the same model, any one fact's adapter
  rewords the base model's long "I don't know" answers to unrelated questions without changing what they
  say. The guarantee is for one removal from the set as learned; each later removal is verified and
  reported by `remove` (`spilledFrom`, `remainingRecallMissed`).
- Removal reports the removed fact's check answers next to the base answers recorded when it was
  learned (`checkAnswersRestored`), the probe answers, and whether every remaining fact is still recalled.

## Worker

`orvlet_train.py facts <create-bank|learn|remove|ask> <request.json>`
(`packages/desktop/native/train-worker/orvlet_learned_facts.py`). Each operation is one process; the
result is written to the request's `resultPath`. Refusals exit with code 3 and an `error` event with a
`code`. The worker holds no state between processes: "after restart" means a new process that reads the
bank from disk. It never reaches the network.

## Ownership, product path and serving

- The bank folder is the single source of truth. Main's training supervisor is its only writer in the
  product: `{dataRoot}/training/learned-facts/<adapter id>/`, one worker process at a time, refused while
  any training job runs (`refuseWhenBusy`) or another fact change is in flight, under the training power
  policy. Main keeps no copy of fact state; every view is read from `bank.json`.
- Requests on the existing `trainAndExport` channel (`packages/shared/src/train-and-export/learnedFactsRow1639.ts`):
  `{op:"learnedFactsState", model}`, `{op:"learnFact", model, fact:{statement, question, answer,
  checkQuestions:[3]}}`, `{op:"removeLearnedFact", model, factId}`. Main generates the fact id. The first
  learn for a model creates its bank with the fixed product probe and anchor lists
  (`LEARNED_FACTS_PROBES`, `LEARNED_FACTS_ANCHORS`) and the model's catalog id. Results are validated
  against the shared schemas and returned as a `LearnedFactsView` with a plain-English outcome.
- The served adapter is `{dataRoot}/adapters/learned-facts-<model slug>/` with a record that satisfies the
  adapter-library schema (method `sft`, LoRA, rank = sum of fact ranks, plus `learnedFacts`), so it is
  listed under Train → Adapters and loads in the engine through the existing load-profile path
  (**Try in engine**, `load {model, adapter}`), never through an API request.
- Train tab: a **Learned facts** card chooses an MLX chat model, lists its kept facts (each with its
  learn check's probe results and **Remove**), counts rejected facts with their reasons, shows the
  last outcome, and has fields for the statement, question, answer and three check questions with
  **Learn this fact** (enabled only when all are filled).

## Learning from a document, a selected page or a chat, approved in the chat (2026-10-20)

- **Proposal.** While the user chats with any model (including one the Orvlet Engine serves), they can
  attach a document, send a page selection to the chat, or paste text and ask Orvlet to learn facts from
  it. The task's model proposes facts as one fenced block whose info string is `orvlet-learn-facts`:
  `{"source": "<short label, e.g. the file name or page title>", "model": "<optional library model id>",
  "facts": [{statement, question, answer, checkQuestions: [3]}]}`, at most 8 facts, each valid under
  `learnedFactInputSchema` (`learnedFactsProposalSchema`). The official `learn-facts` skill tells models
  the format and that every fact must be stated in the source text. A proposal is only a suggestion:
  Orvlet extracts nothing by itself and never learns a fact the user did not approve.
- **Approval in the chat.** A completed (not streaming) block in an assistant message renders as a
  **Learn facts** card instead of code: the source, a model picker (MLX chat models in the Library; the
  proposal's `model` is preselected when it is one of them) and, per fact, its exact statement, question,
  answer and three check questions with **Learn this fact** and **Dismiss**. Clicking **Learn this fact**
  is the approval of that exact text: the card sends `{op:"learnFact", model, fact}` through the same
  `trainAndExport` request the Train card uses, so Main's single-writer bank, `refuseWhenBusy`, the power
  policy and every check above apply unchanged. The card then shows the plain-English outcome (learned
  and served, or not learned with the reasons). Facts learned here are listed, and removable, in Train →
  Learned facts.
- An invalid block (bad JSON, wrong shape, more than 8 facts) renders as ordinary code with the notice
  "This fact proposal is not valid, so it cannot be learned." Outside the desktop app on a Mac the card
  says learning runs only there. The card holds no state beyond its own session view; the bank stays the
  source of truth.

## Not covered

GGUF models (the engine
applies adapters only to MLX models), facts longer than 400 characters, more than 32 facts per model,
automatic extraction of facts from conversations (a fact is only ever learned after the user approves
its exact text), user-edited probe lists, and any claim beyond the measured model and probe set.

## Acceptance

1. CPU tests (`tests/test_learned_facts_row1639.py`): fact validation and held-out check questions,
   normalisation and whole-word recall, exact rank composition and exact removal, bank versioning.
2. A real small local model run (`tests/run_learned_facts_acceptance_row1639.py`, one process per
   operation): a fact is learned and its three check questions are answered after a restart, neighbouring
   probes keep their base answers, an over-general fact is rejected by the leak check, and removing the
   fact restores the base answers to its check questions.
3. Main and UI tests (`tests/learned-facts-row1639.test.ts`, `packages/ui/test/trainLearnedFactsRow1639.test.tsx`):
   bank created once, accepted fact served, leaking fact rejected with nothing served changing, removal
   rebuilds or deletes the served adapter, refusals before spawning.
4. The composed adapter loads in the real Orvlet Engine and answers a check question over
   `/v1/chat/completions`; after removal the engine answers like the base model.
5. While served (`tests/fixtures/learned-facts-engine-served-row1639-ui.mjs`, source-built app, isolated home): a
   real Orvlet Engine process serves an MLX chat model as the task's model (a loopback proxy only pins
   sampling and records exchanges). The served model reads an attached document and writes the
   `orvlet-learn-facts` block itself; facts are approved in the chat and trained by Main's worker into a
   separate adapter for another Library model while the same engine keeps answering chat (an app turn and
   direct requests during training). Afterwards the engine loads `{model, adapter}` and answers a check
   question, the base weights' SHA-256 is unchanged, and Remove in Train → Learned facts drops one fact.
