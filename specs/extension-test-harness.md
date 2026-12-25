# Offline test harness for extensions (row 1643)

Extension authors (`specs/extensions.md`) can test an extension without a task, a model or the
network: `orvlet extension test <folder or file>` and **Run tests** on the extension's row in
Settings → Extensions load the extension in a host double, feed it recorded cases and report
pass or fail per case.

## Test files

- A folder extension keeps its tests in `tests/*.test.json`; a single-file extension `<name>.ts`
  keeps them in `<name>.test.json` beside it. Files run in name order.
- Each file is `{ "cases": [ … ] }` with 1–500 cases, validated at runtime (an invalid file is
  reported as one failing entry and its cases do not run). A case has a `name` and one target:
  - **Event:** `{ "event": "tool_call", "payload": { … }, "expect": { "block": "text" } }`. Any
    event name of the API (`tool_call`, `tool_result`, `user_prompt_submit`, `session_start`, …).
    The payload is passed to every handler of that event exactly as recorded. For `tool_call`,
    `expect.block` checks that a handler blocks with a reason containing the text,
    `expect.input` that it rewrites the input to exactly that object, `expect.none` that it does
    neither. Without `expect` a case passes when every handler returns without failing.
  - **Tool:** `{ "tool": "name", "input": { … }, "expect": { "isError": false, "content": "text",
    "display": { … } } }`. The result is normalized like a task's (`content`, `isError`, the
    `display` Markdown or table); `content` is a substring check, `display` an exact match.
  - **Widget (render request):** `{ "widget": "name", "expect": { "title": "…", "markdown": "text",
    "snapshot": "exact Markdown" } }`.
- Handlers run with the task's limits (event 5 s, tool its own timeout, widget 5 s); the context a
  tool or widget receives names the extension folder as `cwd` and `workspaceRoot` and the session
  id `extension-test`.

## Isolation

The extension is loaded with the loader's test mode (`loadExtension(…, { test: true })`):

- `fetch` rejects with "Network access is off while extension tests run."; `require` of
  `http`, `https`, `http2`, `net`, `tls`, `dgram`, `dns`, `child_process`, `cluster`,
  `worker_threads`, `inspector` and `sqlite` throws.
- `fs` and `fs/promises` accept only paths inside the extension folder (the single file's folder for
  a single-file extension); relative paths resolve against the process working directory as the
  file system does. File descriptors and other arguments pass through.
- `process.env` is `{ ORVLET_EXTENSION_TEST: "1" }`; `orvlet.database` rejects every statement.
- No session store, settings file, error log, provider or model is opened. Errors and log lines
  of the run are returned in the report only (they are not written to the extension error log).

This is the same V8 context as normal loading; like it, it separates and bounds an extension but
is not a sandbox against hostile code.

## Where it runs

- **CLI.** `orvlet extension test <path> [--json]` prints `PASS`/`FAIL` per case and a total, or
  the report as JSON. Exit code 0 when every case passes (and there is at least one), 1 otherwise,
  2 for a usage error or a path that is not an extension.
- **Settings.** Each row in Settings → Extensions has **Run tests**. The Host runs
  `extensions/test {workspace, id}` on the machine that runs the workspace (remote workspaces
  included) and the row lists each case. A project extension runs only while it loads (trusted
  folder, enabled for its current source); an extension the allowlist blocks never runs. The
  result is bounded (5,000 cases, messages 2,000 characters, the last 200 log lines).
- Adding test files to a project extension's folder changes its source hash (they are `.json`
  files of the folder), so it needs to be enabled again, like any other change.

## Verification

- `apps/orvlet-cli/packages/bootstrap/test/extension-test-harness-row1643.test.ts`: a sample
  extension with a `tool_call` hook, a tool and a widget passes its recorded cases; a deliberately
  broken hook fails with the failing case named; `fetch`, `require("node:https")` and reading a file
  outside the extension folder are refused; no file appears in the isolated home; the CLI command's
  output and exit codes; the protocol operation's project-extension refusal.
- `packages/ui/test/extensionTestRunner.row1643.test.tsx`: Run tests shows the report and the
  refusal reasons.
- Real app: `tests/fixtures/v508-missing-rows-ui.mjs` (isolated Electron run).
