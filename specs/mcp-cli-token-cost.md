# MCP server context cost versus an installed CLI (row 1996)

`orvlet mcp cost <name>` tells the user what a configured MCP server's tool schemas cost in context
tokens, compares that with the help text of an equivalent CLI already installed on the machine, and
suggests disabling the server when the CLI is cheaper. Owned by `apps/orvlet-cli/packages/cli`
(`src/mcp-config/cost.ts`, parsing in `parse.ts`, dispatch in `command.ts`).

## Product rules

- **Usage.** `orvlet mcp cost <name> [--scope user|project] [--cli <command>] [--json]`. The server is
  looked up like `mcp get`.
- **Local only.** The command uses no network. A command (stdio) server is started like any
  connection of that server; a URL server is connected only when its host is loopback
  (`localhost`, `127.0.0.0/8`, `::1`). Any other URL is refused before a connection is attempted
  and the message says so.
- **Server cost.** The tools the server lists are measured the way the agent sends them: the
  estimated tokens (`estimateToolSchemaTokens`) of each tool's name, description and input schema,
  summed. The report gives the tool count, the total and the three largest tools.
- **Equivalent CLI.** `--cli <command>` names it (a bare command name on `PATH`; paths are refused).
  Without it, a small built-in table maps well-known server names or commands (github to `gh`,
  git to `git`, docker, kubernetes to `kubectl`, aws, gcloud, azure to `az`, postgres to `psql`,
  sqlite to `sqlite3`, redis to `redis-cli`, terraform) to a CLI; no match means no comparison.
- **CLI cost.** `<command> --help` runs once without a shell, with a 5 s timeout and 512 KB output
  cap; stdout, else stderr, is the help text even when the exit code is non-zero. Its estimated
  tokens are the CLI cost. It is the top-level help only, so it is a lower bound of what a model
  reads while using the CLI. Not installed, timed out or empty means "not installed".
- **Verdict.** `redundant` when the CLI is installed and its help costs fewer tokens than the
  server's schemas; `keep` when it is not installed, there is no known CLI, or the CLI help is not
  cheaper. Only `redundant` carries a suggestion.
- **Suggestion, never a change.** The command prints how to disable the server (set
  `"enabled": false` in the named file, or `orvlet mcp remove <name> --scope <scope>`). It does
  not edit any configuration, approval or credential.
- **Output.** Text lists server, tools, tokens, CLI, CLI tokens, verdict and suggestion. `--json`
  prints `{ server, scope, tools, schemaTokens, largestTools, cli, cliInstalled, cliHelpTokens,
  verdict, suggestion? }`. Tokens are estimates (characters divided by a fixed divisor), not a
  tokenizer count. Exit 0 on a report; 1 on an unknown server, a refused URL, a failed connection or
  invalid arguments. Server output and help text are never printed; no secrets are read or shown.

State ownership: configuration files remain owned by `mcp-config`; the report is computed per run
and stored nowhere.

## Acceptance scenario

Fixture stdio MCP server and fake CLI scripts in a temporary `PATH`; no network.

1. Fake CLI with a short help: report shows the tool count and schema tokens, the CLI tokens, verdict
   `redundant` and the disable suggestion; the configuration file is byte-identical afterwards.
2. Fake CLI with a very long help: verdict `keep`, no suggestion.
3. CLI not on `PATH`: `cliInstalled: false`, verdict `keep`.
4. A remote `https://` server: refused with exit 1 before any connection.
5. Unknown server name: exit 1.
6. `--cli ./x` or `--cli "a b"`: refused.
7. `--json` is one parseable object with the fields above.
8. A name/command match (server named `github`) picks `gh` without `--cli`.
