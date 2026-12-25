# Typed-decision playground (row 2470)

A local Settings page runs one closed question set against one to three models side by side, keeps
every run in a history that shows how answers moved, restores an earlier run into the page, and
exports the request as curl, Python or an MCP client configuration.

## Where it lives

**Settings → Decision playground** (`packages/ui/src/settings/decision-playground/`), in the Models
group next to Compare models. It needs an open local project because it calls the models through
that workspace's agent (`IOrvletAgentService.generateWorkspaceText`), so the privacy filter, model
request admission and timeout rules are the same as any other model call. It is not a hosted page
and nothing leaves this Mac except the model request the user's own provider receives.

## Question set and run

A question is `{ id, question, options }` with 2 to 12 distinct string options; a set holds 1 to 20
questions. The page starts with a small example set the user can edit, add to or remove. The prompt
(`decisionMessages`) asks for exactly one JSON object
`{"answers":[{"id":"<question id>","answer":"<one option, copied exactly>"}]}` and is the same for
every chosen model.

Each answer is checked against that question's closed options (`parseDecisionAnswers`): `think`
blocks and one surrounding Markdown fence are removed, the JSON is parsed once, a missing or
non-JSON answer is `invalid`, and a value that is not exactly one option is `invalid` with the text
the model wrote. Nothing is retried or guessed.

A run stores `{ id, at, models, questions, answers by model, durationMs }`. Models are called in
parallel through the agent; a model error is an `error` answer per question, not a failed run for
the others.

## History, movement and restore

The last 30 runs are kept in browser storage under
`orvlet-decision-playground:<workspaceIdentity?.trim() || workspacePath>`. The page lists every run
newest first. **Restore** loads that run's questions and model choices into the editor and shows its
answers in the table, without asking a model again. For the displayed run, `answerMovement` compares
each model's answer to every question with the previous run and lists only the answers that moved
(or says that none did).

## Exports

With a run displayed, **Export curl**, **Export Python** and **Export MCP config** write a request
snapshot into the page (copyable, no network):

- curl: an OpenAI-compatible `POST /v1/chat/completions` with the selected model and the exact
  messages, and an `Authorization` header only for a non-engine model.
- Python: the same request with `urllib.request`.
- MCP: `{"mcpServers":{"orvlet":{"command":"orvlet","args":["mcp","serve"]}}}`, the client
  configuration for Orvlet's own MCP server (specs/mcp-server-mode.md).

## Verification

- `packages/ui/test/decisionPlayground.row2470.test.ts`: strict parsing (fence, `think`, missing
  question, value outside the options, non-JSON), movement between two runs and the three exports.
- `tests/fixtures/decision-playground-compare-real-app.row2470.mjs` (real Electron, disposable
  profile, two distinct real local GGUF models each on its own loopback llama-server behind a
  recording proxy): run one question set with text context against both models, validate both raw
  replies against the closed options and against the side-by-side table, and show the run in
  history — still there, with Restore asking no model again, after reopening the page and after a
  full relaunch on the same profile. The playground has no image input; image context belongs to
  `/decide` (specs/typed-decisions.md).
