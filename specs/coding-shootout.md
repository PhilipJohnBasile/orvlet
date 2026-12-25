# Real-repository coding shootout (row 2613)

`orvlet eval --shootout --shootout-endpoint <name=http://127.0.0.1:PORT/v1[#model[#contextWindow]]>... [--shootout-repo <dir>]
[--shootout-task <id>]... [--out <report.json>] [--json]` runs five coding tasks on a repository for each chosen local model
endpoint and reports, per model and task, time to passing check, tool calls, failed attempts and tokens.

## Product rule

- Tasks: `fix-bug`, `add-feature`, `refactor`, `write-tests`, `diagnose-build`. The built-in repository
  (`apps/orvlet-cli/packages/cli/src/eval-shootout/fixture.ts`) is plain ESM JavaScript with the Node test runner, so it
  needs no install and no network. `--shootout-repo <dir>` copies a user's repository (without `.git` and `node_modules`)
  and runs the same prompts against it; the checks then are the built-in ones, so use it with a repository that has the
  same files, or restrict with `--shootout-task`.
- Each task runs in its own throwaway copy. The agent is the real headless agent (`exec --mode edit`) with its tools, in an
  isolated home whose only provider is the endpoint. Endpoints must be `http` loopback addresses; a key for an endpoint that
  needs one is read from `ORVLET_SHOOTOUT_KEY_<NAME>` and never written to the report.
- A task passes when its check command exits 0 after the agent finished (hidden acceptance tests are written first for
  `add-feature`), and for `refactor` exactly one `clamp` definition remains in `src/`, for `write-tests` the new file holds at
  least three tests.
- Metrics: `secondsToPass` (wall time of the agent run plus check, null when failed), `toolCalls` (distinct tool calls in the
  event stream), `failedAttempts` (failed tool calls plus one when the final check failed), `tokens` (provider-reported
  total across the run). The report is `orvlet.coding-shootout` v1 JSON plus a table on stdout.
- Nothing is uploaded; the endpoint, the repository and the report stay on this Mac.

## State ownership

The command owns its temporary home and repository copies and removes them when it finishes or fails.

## Executed / Not run

See `docs/parity-workstreams/receipts/q3-app2-20261030/row2613/`. Unit tests: `apps/orvlet-cli/packages/cli/test/eval-shootout.row2613.test.ts`.
