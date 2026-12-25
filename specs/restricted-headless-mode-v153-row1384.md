# Restricted headless configuration

`--restricted` is an opt-in execution mode for `orvlet exec`, `orvlet -p`, `orvlet --target`, and
`orvlet eval`. It is intended for unattended runs that must use a stable application configuration
without letting saved user or project runtime settings alter the run.

## Ownership and configuration boundary

- The CLI owns switch scope, explicit command-line options, the Full access refusal, and forwarding
  the restricted bit to each case process.
- The bootstrap app owns the decision to start with restricted configuration. It passes this policy
  to the existing config adapter before settings are read or merged.
- The config adapter skips user and project runtime config files, including `.agents/mcp.json`,
  while preserving system defaults, environment-derived settings, and explicit CLI overrides.
- The Provider Registry remains the source of the user's selected provider, model credentials,
  and endpoint needed to execute inference. Skipping runtime settings must not fabricate or replace
  provider authorization.
- Workspace instructions and files remain task input. This configuration boundary does not claim
  an operating-system sandbox or suppress the normal workspace read/write capability checks.

## Invariants and failure behavior

- Restricted policy is applied before the runtime config is constructed, so settings cannot cause
  plugin, MCP, hook, permission, mode, or other runtime configuration to be merged from user or
  project config files.
- CLI `--config` overrides and environment settings remain higher-priority explicit inputs; the
  existing restricted admission still forces its tool and permission constraints and refuses Full
  access.
- Deny rules continue to apply. Saved allow rules do not grant permission in restricted mode, and
  anything that would ask is denied.
- Normal invocations without `--restricted` keep their current user/project configuration behavior.
- Skipped files are reported as skipped in config provenance when their explicit paths are known;
  they are not parsed, diagnosed, or treated as missing config.
- The change has no persistence migration and does not change saved settings or approvals.

## Acceptance scenarios

1. An isolated `exec --restricted` run with user and workspace config that enable plugins, MCP,
   hooks, custom runtime features, or permissive tool settings receives system defaults plus CLI and
   environment inputs, with the restricted overrides still applied.
2. Malformed user or workspace runtime config does not emit parse diagnostics in the restricted
   run because those files are skipped before parsing.
3. The same files are loaded normally without `--restricted`.
4. `eval --restricted` passes the switch to each case and each spawned agent follows the same
   config boundary.
5. Provider Registry resolution continues to use the configured provider and does not invent
   credentials or a product account.
