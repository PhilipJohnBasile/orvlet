# Spec lint gate and link repair (row 2099)

Extends the living spec graph (`specs/spec-graph.md`). Read-only; nothing is changed by the check or by the
repair plan. Orvlet's own frontmatter-less specs are never findings.

## Lint (part of `SpecValidate`, and `pnpm spec:lint`)

`SpecValidate` reports the three graph problems and, since this row, lint findings (`lint`, `counts.lint`); it
is `valid` only when all four are empty. `pnpm spec:lint [folder]` (`scripts/spec-lint.ts`) runs the same
checks over a checkout and exits 1 on any finding, so it can gate a change (it passes on this repository).

| Rule | Finding |
| --- | --- |
| `missing-frontmatter-field` | an indexed spec opens a frontmatter block that lacks `id`, `type` or `title` |
| `unresolved-wiki-link` | `[[id]]`, `[[id#section]]` or `[[id\|label]]` in a spec body matches no spec (links in fenced and inline code, and double brackets that are not ids, such as `[[a \| -1, b]]`, are ignored) |
| `invalid-id` | an explicit id is not lowercase letters, digits, `.`, `_`, `-` or `/`, starting with a letter or digit |
| `unknown-status` | `status` is not `draft`, `active`, `stale`, `done` or `deprecated` |
| `self-link` | `parent`, `depends-on`, `references` or `implements` points at the spec itself |
| `duplicate-list-entry` | a link list names the same id twice |

Each finding has the path, the line in the file where there is one, and a message. Only files the index
reads are linted (explicit specs, files under `specs/`, `SPEC.md`).

## Link repair on rename (`SpecLinkRepair`)

Before a spec's id changes, `SpecLinkRepair { id, newId }` (a read tool, no approval) lists every inbound
link: frontmatter links (`parent`, `depends-on`, `references`, `implements`) with the `SpecEditFrontmatter`
edit that repoints each one, and `[[id]]` body links with their lines. It refuses an unknown id and a new id
that is already used, and it changes nothing: the agent applies the edits with `SpecEditFrontmatter` and `Edit`
through the normal approvals, and renames the id in the spec's own file. The bundled `spec-graph` skill tells
the agent to run it first.

## Verification

Executed: see `docs/parity-workstreams/receipts/thinkrail-20261026/row2099/README.md`.
Not run: a real model renaming a spec; the Specs tree does not show lint badges.
