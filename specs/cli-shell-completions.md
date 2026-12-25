# CLI shell completions

`orvlet completion <shell>` prints a completion script for Bash, Zsh or Fish. The command runs
before agent, provider, storage and model setup. It reads no project files, does not inspect
installed shells or models, makes no network request and writes no files; standard output contains
only the selected shell script.
It is answered from the bundle-banner fast path before any bundled module initializes
(`specs/cli-startup-performance.md`).

## Command contract

- `orvlet completion bash|zsh|fish` writes the script to standard output and exits 0.
- `orvlet completion --help` prints usage to standard output and exits 0.
- Missing or unsupported shell names print a concise error and usage to standard error and exit 1.
- The completion data is static. It includes public top-level commands, global CLI options, the
  public subcommands of `mcp`, `plugins`/`plugin`, `skills`, `engine`, and the supported values for
  finite options such as `--mode`, `--locale`, `--surface`, and `--output-format`. It does not query
  providers, local model servers, repositories, the network or the agent runtime while completing.
- `sandbox` offers `--cwd`, `--mode`, `--network` and `--`. Its mode values are `read-only` and
  `workspace-write`, and its network values are `off` and `on` (`specs/cli-sandbox.md`).
- File-valued arguments may use each shell's ordinary path completion. Prompt text and arbitrary
  positional arguments are never sent anywhere by the completion script.

## Installation

The command prints a script; installation is an explicit shell setup action by the user.

```sh
# Bash: source the generated file from ~/.bashrc
orvlet completion bash > ~/.orvlet-completion.bash

# Zsh: source the generated file from ~/.zshrc
orvlet completion zsh > ~/.orvlet-completion.zsh

# Fish: place the generated file in Fish's completion directory
orvlet completion fish > ~/.config/fish/completions/orvlet.fish
```

The command does not create directories or modify shell startup files. To remove completions, the
user removes the generated file and its source line, if any.

## Acceptance

- All three scripts are emitted without loading the agent runtime or provider configuration.
- Root commands and supported nested subcommands are offered in the matching command position.
- The ordered public root catalog includes `routines` between `review` and `rpc` in every shell.
- Global options and their finite value choices are discoverable; file paths remain completable.
- Unknown shell names fail without printing a partial script.
- Generated scripts and usage contain no credentials, project paths or runtime-derived data.

Implementation and tests live in `apps/orvlet-cli/packages/cli/src/completion-command.ts` and
`apps/orvlet-cli/packages/cli/test/completion-command.test.ts`.
