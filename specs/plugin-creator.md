# Plugin creator

## Goal

Someone who wants to build a plugin can start from a working, valid skeleton instead of reading the
manifest format first, then try it in Orvlet through the same reviewed install path as any other
plugin. This is the local equivalent of the plugin creation help OpenAI announced at DevDay 2026;
submitting to a vendor's directory is not part of it (Orvlet has no plugin directory service).

## Command

`orvlet plugins create <directory> [--json]` (`orvlet plugin create` is the same command).

- The plugin name is the last segment of `<directory>`. It must be 1–64 characters of lowercase
  letters, digits and hyphens, starting with a letter or digit; otherwise the command stops with
  `Plugin name must be lowercase letters, digits and hyphens: <name>` and writes nothing.
- `<directory>` must not exist, or be an empty folder. A file or a non-empty folder is refused with
  `<directory> already exists and is not empty`, and a symbolic link (even to an empty folder) with
  `<directory> is a symbolic link; choose a real folder`; nothing is written. Files are created with
  exclusive creation, so a file that appears meanwhile is never overwritten.
- It writes a **local development marketplace** that holds the plugin, in the Claude Code format
  Orvlet reads (`specs/plugin-sources.md`):

  | File | Content |
  | --- | --- |
  | `.claude-plugin/marketplace.json` | marketplace `<name>-dev`, owner "Local development", one entry `<name>` with source `./plugins/<name>`, version `0.1.0` |
  | `plugins/<name>/.claude-plugin/plugin.json` | `name`, `version` `0.1.0`, `description` |
  | `plugins/<name>/skills/<name>/SKILL.md` | an example skill with `name` and `description` front matter |
  | `plugins/<name>/commands/<name>.md` | an example slash command with a `description` |
  | `plugins/<name>/README.md` | how to edit, validate and try the plugin |

  The skeleton adds no hooks, MCP servers or executables, so installing it runs nothing.
- After writing, the command validates the marketplace and the plugin with the same validator as
  `orvlet plugins validate` and reports its diagnostics. Any error exits with status 1 and keeps the
  files for inspection.
- On success it prints the directory, the marketplace and plugin names and the two commands that
  try it: `orvlet plugins marketplace add <directory>` and
  `orvlet plugins install <name>@<name>-dev`. It does not run them: adding a marketplace and
  installing a plugin stay explicit user actions with their normal review. The directory in the
  printed command is shell-quoted (single quotes, with `'` written as `'\''`) whenever it contains
  anything other than letters, digits and `_/.:@%+=,-`, so pasting it runs exactly that command. `--json` prints
  `{ directory, marketplace, plugin, files, ok, diagnostics, next }`.
- No network access; only files below `<directory>` are written.

## Ownership

The scaffold is created by `createOrvletPluginScaffold` in `@orvlet/bootstrap`
(`apps/orvlet-cli/packages/bootstrap/src/plugin-scaffold.ts`), the same package that owns
`validateOrvletPluginPath`; the CLI command only parses arguments and formats the result.

## Verification

`apps/orvlet-cli/packages/bootstrap/test/plugin-scaffold.test.ts` in an isolated home: the created
files, a clean validation, refusal of a bad name and of a non-empty directory (nothing written), and
the documented try-out path: adding the created directory as a marketplace and installing
`<name>@<name>-dev` lists the plugin with its skill and command.
`apps/orvlet-cli/packages/cli/test/plugins-create-command.test.ts` runs the command with human and
JSON output and a usage error.
