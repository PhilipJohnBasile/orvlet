# Scoped rules

Rules are Markdown files whose frontmatter says when they apply, so the system prompt carries only
the rules that matter for the work at hand. Reference: Cursor project rules (always, by file glob,
by the agent's judgment from a description, or by @-mention). No code was copied.

## Sources

- **Orvlet rules**: `.orvlet/rules/**/*.md` and `.agents/rules/**/*.md` (also `.mdc`) in the project
  folder. They are Orvlet's own content, like `AGENTS.md`: always on, listed in Settings → Config
  inheritance under Orvlet with "Loaded by Orvlet", never toggled there, and never scanned as
  another tool's text.
- **Inherited rules** from other agent tools (Cursor `.cursor/rules`, Windsurf `.windsurf/rules`,
  Copilot `.github/instructions`), with their own switches (`specs/config-inheritance.md`).

## Activation

Frontmatter follows the Cursor dialect for Orvlet rules:

| Frontmatter | Mode | Behavior |
| --- | --- | --- |
| `alwaysApply: true` | always | In the context of every task of the project, after `AGENTS.md`. |
| `globs` (a comma-separated string or a list) | scoped | Attached once, as a `scoped_rule` reminder, when a Read/Edit/Write touches a matching file (`specs/config-inheritance.md`, "Scoped rules"). |
| only `description` | on request | Listed with its description and path; the agent reads the file when it judges it relevant. |
| none of these | manual | Never attached automatically; the user brings it in with `@rule:<name>` in a message. |

- `@rule:<name>` (composer reference, `specs/composer-context-references.md`) reads the first of
  `.orvlet/rules/<name>.md`, `.orvlet/rules/<name>.mdc`, `.agents/rules/<name>.md`,
  `.cursor/rules/<name>.mdc`, `.cursor/rules/<name>.md`, `.windsurf/rules/<name>.md` that exists,
  through the Read tool and its approvals, and attaches it to that message. `<name>` must match
  `[A-Za-z0-9._-]{1,100}` without `..`; any activation mode can be mentioned.
- Rules follow the precedence and duplicate rules of config inheritance; an Orvlet rule wins over
  an inherited rule with the same text.

## Verification

- `packages/services/test/configInheritance.test.ts`: Orvlet rules are discovered from both folders
  with each activation mode, shown as loaded by Orvlet, and reach the runtime bundle (always →
  instructions, globs → scoped rules, description → on-request list, manual → none).
- `apps/orvlet-cli/packages/core/test/composer-context-references.test.ts`: `@rule:<name>` parsing,
  the candidate order and the Read call.
