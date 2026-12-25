# Contributing to Orvlet

Thanks for helping. Orvlet is an independent, local-first desktop workbench, and contributions have
to keep it that way: no accounts, no telemetry, no hidden network requests, and the user's approvals
and data are never weakened or reset.

## Before you start

Read these first; they are what the code is reviewed against:

- The ground rules below: ownership boundaries, workspace identity, logging and verification.
- [specs/standalone-desktop.md](specs/standalone-desktop.md): the network policy and acceptance
  criteria. Read it before touching startup, authentication, providers, networking or language.
- [DESIGN.md](DESIGN.md) and [CONTEXT.md](CONTEXT.md): interface design and vocabulary.
- The spec for the area you are changing, in [specs/](specs/).

## Ground rules

- **Spec first.** Update the relevant specification before changing behavior, in the same pull
  request.
- **No new network traffic** unless it is an explicit, user-initiated operation described in a spec.
  No telemetry, crash upload, vendor catalogs, forced updates or background retries.
- **Keep safety boundaries intact:** tool approvals, Full access confirmation, the command sandbox,
  folder trust, credential storage and stale-run defenses.
- **English only** for interface text, errors, comments and documentation.
- **Preserve licenses and notices.** Keep copyright headers, `LICENSE`, `NOTICE.md` and
  `THIRD-PARTY-NOTICES.md` intact; run `node scripts/licenses.mjs check` after dependency changes.
- Never commit API keys, tokens or personal data, including in tests and fixtures.

## Finding work

Open work is tracked the usual GitHub way: one issue per piece of work.

- Issues labelled `help wanted` are ready for contributors. Each one says what to build or finish
  and, under "Done when", how the result is judged.
- Issues labelled `waiting on maintainers` need hardware, an account or a decision that
  contributors cannot supply. Ask in a comment what would move one forward.
- `size: S` to `size: XL` and `area: …` labels help you filter.

1. Comment on the issue to claim it, so nobody duplicates the work. A maintainer assigns it to you.
2. Open a pull request that says `Closes #<issue>` and exactly how you verified the result. A result
   counts only when it runs for real in the app, the CLI or against a real model, not when its code
   merely exists.
3. A maintainer checks the result against "Done when", records it and merges. Merging closes the
   issue.

Issues labelled `ledger` are generated from the maintainers' feature ledger, and their text is
overwritten when the ledger changes; discuss in the comments rather than editing the description.
[LEDGER.md](LEDGER.md) summarizes the ledger's status, and `docs/parity-data/` holds the full table in
the format Orvlet's Project Parity Ledger opens. Both are regenerated on every export, so do not edit
them by hand. To propose something new, open a feature request.

## Setup

Use Node.js 26.12.0 or later and pnpm 10.33.2 on an Apple Silicon Mac:

```sh
pnpm bootstrap
pnpm dev:desktop
```

## Checks

Run the local integration gate and include its summary in your pull request:

```sh
ORVLET_VALIDATION_DIR=$(mktemp -d) bash scripts/validate-integration.sh
```

It covers the English source check, regression and UI tests, typecheck, lint, architecture checks,
native Swift tests, CLI/TUI builds and the desktop bundle. Add targeted tests for the behavior you
change. Report checks you ran separately from checks you did not run (a real Electron launch, a real
model, packaged offline startup); never describe an unrun check as passing.

Hosted GitHub workflows are manual-only and are not required for a pull request.

## Pull requests

Keep changes focused, describe the user-visible behavior, link the spec you updated, and fill in the
pull request checklist. Report security problems privately as described in
[SECURITY.md](SECURITY.md).

By contributing, you agree that your contributions are licensed under the
[Apache License 2.0](LICENSE).
