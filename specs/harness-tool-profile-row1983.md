# Per-model harness profile: bash-only versus predefined tools (row 1983)

## Product rule

A model's **Tool set** (Settings > Model provider > a model > Prompt size area) is one of:

- `all` (absent value): the prompt size profile decides, as before.
- `coding-agent`: Bash, Read, Write, Edit, Glob, Grep (row 2134, `specs/flint-model-library.md`).
- `bash-only` (new): Bash is the only tool sent. The model reads, searches and edits files with shell
  commands. Planning tools (TodoWrite, ExitPlanMode) are not offered, so planning is off for this
  profile; `all` and `coding-agent` keep their existing planning behavior.

Stored as `toolProfile` in the model's properties (`packages/shared/src/model-config.ts`,
`TOOL_PROFILES`). It is chosen per model by the user, or defaulted at discovery.

## Defaults

`defaultToolProfileForDiscoveredModel`: a model discovered on a local endpoint that reports a context
window of 8,192 tokens or less starts with `bash-only`. Larger or unreported windows, remote models and
Flint models (which keep `coding-agent`) are unchanged. A choice already stored on the model is never
overwritten by discovery. The user can change it in the model editor; the default is a starting point
and is not claimed to be the best choice for every small model.

## Visibility

The model editor's Tool set choice lists "Bash only (shell is the only tool)" and its help text says
what is and is not offered, that commands still ask for approval, and that small local models start
there. The provider-visible tool list the runtime sends is the same selection
(`selectPromptProfileTools`), so the tool set shown is the tool set used.

## Safety

The profile only narrows the set; it never adds a tool. Bash keeps its own permission, sandbox, timeout
and output-limit pipeline, so approvals are unchanged. Tools a main-agent profile names explicitly stay
offered (`specs/agent-profiles.md`). Tool search has nothing to defer under this profile.

## State ownership

The model config owns `toolProfile`; the runtime reads it per model step (`runtime/methods/config.ts`);
discovery writes the default only into the saved personal model config.

## Acceptance

1. With `toolProfile: "bash-only"` the first request of a scripted-model run carries exactly one tool,
   `Bash`, whatever the prompt size profile; the same task under `all` carries many more, and the
   schema token count is reported for each.
2. A scripted model completes a file-edit task through Bash alone and the Bash call still goes through
   the permission broker.
3. Discovery gives a local 4,096-token model `bash-only`, and leaves a 16,384-token model, a remote model
   and an already-profiled model unchanged.
4. Schema validation accepts `bash-only` and rejects unknown values.

## Measured comparison (row 1983)

`orvlet eval --tool-profile-bench --tool-profile-endpoint <http://127.0.0.1:PORT/v1>
[--tool-profile-model <id>] [--apply]` runs one fixed four-task coding set (slugify, cart, ranges,
wordcount; each with a hidden `node:test` acceptance file) under `bash-only` and `coding-agent`
with a real loopback model. For each profile it reports `schemaTokens` (the exact tool definitions
the runtime would send), task success, prompt/completion tokens, tool calls, requests and elapsed
time. `chooseMeasuredProfile` picks higher success first and fewer total tokens on a tie.

With `--apply`, the measured winner is written as the model's `toolProfile` in the saved model
config (`~/.orvlet/v2/provider_config.json`, override the root with `ORVLET_HOME`), the same field
the model editor writes. A stored choice is never overwritten by discovery, so the next run uses
the measured profile without a manual choice. The endpoint and model can also come from
`ORVLET_TOOL_PROFILE_BENCH_ENDPOINT` / `ORVLET_TOOL_PROFILE_BENCH_MODEL`; the endpoint must be
loopback.

Not claimed: the winner on one four-task set is a measurement for that model and set, not a
permanent recommendation, and a single run is not a statistical result.

## Not proven here

Only tool-schema cost and scripted-model behaviour are measured in the unit tests; the measured
comparison above is the real-weight run.
