# CLI configuration provenance

## Behavior and scope

`/debug-config [key-prefix] [--json]` is a local inspection command in the interactive TUI and
headless CLI. It reports the runtime configuration snapshot materialized by the existing
`ConfigFactory` for this CLI session, including the contributing layer and file for each effective
key. It never sends a model prompt, changes configuration, executes a command, grants permission or
starts an additional configuration owner. It remains usable without a configured provider.

This is the CLI runtime-config domain: system defaults, user config, discovered project files,
environment and explicit CLI overrides. Provider-registry settings, the TUI preference file, and
later per-session choices have separate owners and are named as outside this snapshot. The report
must not label a materialized config snapshot as current provider credentials or live session mode.
A later session mutation does not retroactively rewrite the captured startup layer history.
For example, `ui.locale=auto` describes the loaded preference before locale resolution.

A prefix limits the displayed configuration paths; malformed arguments refuse locally. A missing
prefix match says no matching configuration key exists. Text and JSON contain the same redacted
information. Existing custom-command precedence, headless routing and busy-TUI local-command
interception remain intact. No literal `/debug-config` text may reach a provider.

## Ownership and provenance

```text
loaded/validated layers → existing ConfigFactory merge → runtime config + derived provenance
                                                        └→ session facade → CLI command report
```

The factory captures provenance while applying the existing merge, using the same validated
inputs, ordering and resulting values. It does not independently load files, replay a different
merge algorithm or use ConfigPort's historically flattened all-System source labels as evidence.
The provenance is a redacted derived snapshot, not another accepted configuration store.

- System defaults, each loaded user/project file, environment and CLI are distinct sources.
  Project files retain their actual path and discovery order. The environment report names only
  supported variable names used by the resolver, never an environment dump.
- Explicit assignments at a higher layer have that layer as their source even when the value is
  unchanged. Additive plugin directories and hook matchers retain contributing sources; arrays
  replaced by existing semantics identify the replacement source.
- Ordinary nested-object replacement behavior is preserved. If a later object removes a lower
  sibling and ConfigPort supplies the default, the report says default fallback and identifies the
  layer that removed the lower value. Feature booleans follow the exact-key merge in
  `cli-run-overrides.md`: an untouched feature retains its earlier value and origin, while an
  explicit higher-layer assignment has that layer as its origin. The observer reports the real
  result; it never replays or changes either merge policy.
- MCP source resolution follows the factory's existing per-scope `.orvlet` versus `.agents` rule
  and final named-server resolution. A fallback MCP file is identified by its actual path; a server
  excluded by that rule is not reported as an effective contributor.
- Existing validation errors, project hooks withheld for trust and project keys ignored by the
  project configuration policy (`config_project_keys_ignored`, `specs/project-config-trust.md`; key
  paths only, never values) remain diagnostics, not effective values. Fields discarded by the existing schemas are absent from the effective-key report. Missing, skipped and failed files are distinct from loaded files. No
  provenance is invented for an unknown source or a config object supplied by an older embedding
  client without the new metadata.

## Redaction and bounds

The public report is runtime-validated and contains only bounded display values and source
metadata. Values are revealed only for explicitly allowlisted ordinary settings. MCP command
arguments/environment/headers/URLs, hook commands, plugin options, arbitrary custom keys and proxy
URLs are redacted by default, regardless of their apparent spelling or primitive type. No raw
credential-containing object is returned to the CLI or recorded in a new log.

Paths and diagnostics are bounded and terminal-control characters are removed. Diagnostic output
uses a safe code/path/summary rather than arbitrary parse-error excerpts that could contain source
content. Arrays with redacted contents still indicate their shape/count where available.

The implementation bounds traversal to 5,000 paths/depth 12, display to 1,000 entries, source
history to 16 contributors, files/diagnostics to 100 each and compact report content to 64,000
characters. It explicitly reports truncation. When traversal is truncated, `totalEntries` is the
number of observed paths, not a claim about omitted keys. Absent optional values remain unset; they are not fabricated as zero,
false, empty credentials or a successful file load.

## Persistence and compatibility

No new settings file or migration is introduced. The command inspects the captured existing
runtime snapshot instead of reloading or writing configuration files. Existing startup loading and
legacy migrations remain the responsibility of their existing owner. Adding provenance does not
change RuntimeConfig values, file reads, project trust, MCP connection policy, or default behavior.

## Acceptance

Qualified acceptance (2026-09-27):

- Real disposable user/project/ancestor config files, supported environment variables and explicit
  CLI overrides produce the correct value and exact origin, including same-value overrides,
  intentional nested replacement/default reset, additive and replacement arrays, MCP fallback,
  invalid/missing files, unknown keys and secret-bearing custom values.
- Existing configuration values and merge tests remain unchanged; comparisons prove provenance
  instrumentation does not alter the configuration result.
- Public report validation, prefix/JSON output, provider-unavailable operation, invalid arguments,
  custom-command collision precedence and busy local-command routing refuse model dispatch.
- Built CLI headless output and actual TUI in a disposable POSIX PTY show truthful origins and
  redacted values; fixture source files remain byte-identical through inspection.
- Focused source coverage: 13/13 tests (8 adapter provenance, 2 CLI command and 3 TUI regression
  tests). The related run including existing MCP discovery and core slash commands passed 24/24.
  Contracts/adapters/bootstrap/TUI/CLI builds passed; adapters/TUI/CLI no-emit checks passed.
- Built provider-free CLI and actual POSIX PTY: `scripts/verify-cli-config-provenance.mjs` passed
  5/5 groups. Receipt: `orvlet-cli-test-8e6224/receipt.json` under the host temporary directory.
  Headless JSON, explicit CLI mode source, invalid argument exit 1, redacted MCP/custom values,
  TUI project origin, source-file byte preservation and child cleanup all passed. The fixture
  canonicalizes macOS `/var` versus `/private/var` before comparing discovery paths.
- Source tests, package builds/typechecks and real PTY evidence remain distinct. The PTY uses
  the installed xterm.js parser; it does not prove a desktop terminal window, OS notifications,
  live provider execution, a signed release or provenance for separate settings owners.
