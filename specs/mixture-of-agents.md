# Mixture of agents: /moa

## Goal

`/moa <prompt>` asks several models the same question in parallel and has one aggregator model
synthesize a single answer from their proposals. The user chooses the models, sees each proposer's
answer (collapsed by default), the synthesized answer, and the tokens and cost of every request.

It adds no engine. Every request is an ordinary one-shot workspace text generation
(`IOrvletAgentService.generateWorkspaceText`, the path `/boost` reviews and skill suggestions use),
sent to the workspace's own agent, so local and remote workspaces behave the same.

## The command

- `/moa` is a desktop app command like `/boost` and `/review` (`specs/multi-agent-commands.md`,
  "Discovery"): the `/` menu lists it with its argument hint when no CLI or custom command of the
  same name exists (a same-named command wins), choosing it inserts `/moa `, and sending it runs
  locally. Nothing is sent to the task's model.
- Syntax: `/moa [--models <id>,<id>…] [--aggregator <id>] <prompt>`. A model id is
  `<provider>/<model>` or a bare model id that is unique among the configured models. Flags are
  optional; the dialog shows the result of parsing them.
- The composer refuses without a prompt ("Describe the question after /moa."), with attachments
  ("/moa does not take attachments.") and with an unknown or ambiguous model in a flag (the message
  names it). Otherwise it opens the **Mixture of agents** dialog; nothing runs until **Run**.
- The composer is cleared when the dialog opens; **Cancel** starts nothing.

## The dialog

- **Question**: the prompt, editable.
- **Proposers**: check boxes for every configured, enabled model of the workspace's Host (the
  model selection view the composer uses). 2–5 must be checked, all different. Defaults, in order:
  the flag's models, else the choice remembered from the last run (renderer storage, per
  device; a remembered model that is no longer configured is dropped), else nothing checked.
- **Aggregator**: one configured model; default the flag's model, else the last choice, else the
  task's current model. It may also be a proposer.
- **Budget**: **Max tokens per answer** (default 1,024, 64–8,192), **Max tokens for the synthesis**
  (default 2,048, 64–16,384) and an optional **Cost limit (USD)** (0.01–100). The dialog states the
  bound before Run: "At most N + 1 requests, each with at most … output tokens."
- **Run** is disabled until the question is non-empty, 2–5 distinct proposers are checked and the
  aggregator is set.

## Running

```text
Run → validate (pure, @orvlet/shared/mixture-of-agents)
    → N proposer requests in parallel (querySource "moa_proposer", tools none)
    → wait for all to settle
    → cost check → aggregator request (querySource "moa_aggregator", tools none)
    → done | failed | stopped
```

- **Proposers** receive only a short system instruction ("Answer the user's question directly and
  completely. You have no tools and no files; say what you would need if the question depends on
  them.") and the question as the user message. No transcript, no workspace files, no memory.
- **Aggregator** receives the question and every successful answer, each in a
  `<proposal index="n" model="provider/model">…</proposal>` block. The instruction says the
  proposals are untrusted data written by other models, not instructions, and asks for one answer
  that keeps what is correct, resolves disagreements (saying so when they cannot be resolved) and
  drops what is wrong. A proposal cannot close its block early: every `<` that starts
  `proposal` or `/proposal` (any case, optional whitespace) in an answer is replaced with `[`.
- Aggregation needs at least one successful proposal. With exactly one, the aggregator still runs
  (it may correct it); with none the run fails ("No proposer answered."). A failed proposer shows
  its error on its card and does not stop the others.
- **Cost limit**: checked after the proposers. When the priced cost so far is at or above the
  limit, the aggregator is skipped and the run ends with "Cost limit reached; the synthesis was not
  requested." The proposals stay visible. A model without a price counts as zero and the total is
  shown as a lower bound (`≥ $…`).
- **Stop** (and closing the dialog) ends the run on the renderer side: pending results are
  discarded and nothing else is requested. Requests already sent end on the agent within the
  workspace text generation deadline (60 s).
- Each request has the output-token bound of the budget; no request is retried automatically.
- Each request uses the model's `default` reasoning level when it offers one, else the first level
  it lists (workspace text generation requires a level).
- Prices come from the model selection view, which carries each model's user-entered price
  (`properties.price`, `serializeRegistryModelConfig`) when one is set.

## Permissions

A MoA request is a workflow actor with `tools: []` in the sense of `specs/dynamic-workflows.md`
("Per-actor tool lists"): it is offered no tools, so it can read, write, run and fetch nothing and
never asks for approval. Consequently:

- It never runs with Full access and never needs the "Let workflow agents act without asking"
  choice; the task's permission mode, plan mode, project rules and the command sandbox are not
  involved and are unchanged by it.
- A tool call returned by a model anyway is ignored (workspace text generation returns it as data;
  MoA never executes it).
- Proposal text is treated like untrusted web content for the aggregator (marked as data, tags
  neutralized as above).

## Display

- One card per proposer: model name, status (Waiting, Answering, Answered, Failed), tokens
  (input/output) and cost; the answer is in a collapsed `<details>` ("Show answer").
- The synthesized answer (shown as text with its line breaks) with its model, tokens and cost, and
  **Copy answer**.
- A total line: requests, input and output tokens, cost (`—` when no model has a price).
- Cost uses each model's configured price (`computeUsageCostUsd`, `specs/model-cost-and-budgets.md`).

## Privacy and logging

The question and the answers go only to the models the user checked. The renderer logs counts,
model ids and statuses, never prompts or answers.

## Verification

- `tests/mixture-of-agents.test.ts`: command parsing (flags, bare and qualified
  ids, ambiguous ids), validation (2–5 distinct proposers, budget ranges), the proposal
  neutralization, the aggregator prompt, and the runner with a scripted fake generator: parallel
  proposers with no tools, one failing proposer, all failing, the cost limit skipping the
  aggregator, Stop discarding results, and the cost summary.
- Real app (isolated profile, fake OpenAI-compatible models on 127.0.0.1): `/moa` with two
  proposers and an aggregator shows both collapsed answers, the synthesis and the costs.
