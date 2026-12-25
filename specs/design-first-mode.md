# Design-first mode: a locked design outline and deviation reports

Ledger row 1998 ("Design-first mode: user supplies the abstraction hierarchy, agent only implements").
Clean-room: written from the row's behaviour description only. It sits next to plan mode
(`specs/plan-approval.md`), whose plan the *agent* writes and the user approves; here the *user*
writes the design and the agent implements inside it.

## Product rule

A session may carry a **design outline**: a Markdown or JSON file in the project that lists the
modules the agent may touch, the files each module owns, the actors involved and the public
interfaces each module exposes. The outline is a locked plan.

- The agent is told the outline at the start of every turn and that it implements within it.
- After each tool step that changes files, the runtime compares the real file changes with the
  outline and reports **deviations**. A deviation is one of:
  - `file_outside_outline`: a changed file that no module's `files` pattern matches;
  - `outline_edited`: the outline file itself changed (it is locked; the user edits it);
  - `new_public_interface`: an exported symbol that did not exist before the change and that the
    module's interfaces do not declare;
  - `signature_changed`: an exported symbol whose signature differs from the declared signature
    (or, for an undeclared-signature symbol, from its signature before the change);
  - `public_interface_removed`: an exported symbol that existed before and is gone.
- Deviations are **reported, never silently allowed and never blocked by this feature**. The user
  sees a notice in the chat (a review-loop notice of kind `design`, outcome `concern`) and the model
  receives a `design_deviation` system reminder naming each deviation and telling it not to revert on
  its own, to stop and tell the user, and to continue only on the user's decision. The user decides
  by editing the outline (to accept it), asking the agent to revert, or telling it to continue. Tool
  permission and approval rules are unchanged: a file edit still asks for approval as it did.
- Detection is deterministic: it uses only the tool result's file paths and before/after file
  contents, plus a lightweight lexical parse of exported symbols. No model call is involved.

## Activation and state ownership

- `AgentRuntimeConfig.designOutlinePath` (workspace-relative or absolute path) turns the mode on for
  that session; absent means nothing changes. `orvlet -p`, `orvlet exec` and the TUI reach it with
  `--design-outline <path>` (`GlobalOptions.designOutline`); a blank value is ignored. Child runtimes (subagents, workflow actors) inherit
  nothing and are not constrained.
- The outline is read through the runtime's `fileSystemPort` at the start of each user turn
  (so an edit by the user takes effect on the next turn). A missing or invalid outline never fails
  the turn: a `failed` notice carries the reason, the agent gets no outline and no deviation is
  computed (the failure is visible, not silent).
- The runtime owns the already-reported deviation keys (`kind|path|symbol|actual signature`) in
  memory for the session, so one deviation is reported once. The outline file is the only persistent
  state and belongs to the user.

## Outline format

Markdown:

```md
# Design outline

## Module: billing
Files: `src/billing/**`, `src/billing.ts`
Actors: Invoicer, PaymentGateway
Interfaces:
- `export function charge(amount: number): Receipt`
- `export interface Receipt`
```

- A module starts at a heading whose text begins `Module:` (any level) and runs to the next one.
- `Files:` lists glob patterns (backticks or commas): `*` is within a segment, `**` crosses
  segments, a trailing `/` means the whole folder, anything else is an exact path. Paths are relative
  to the project, with `/` separators.
- `Actors:` is a comma list shown to the model; it is never enforced.
- Interface bullets (under `Interfaces:` or any list item whose first token is a code span) hold
  one declaration in backticks. The name is parsed from it. A declaration with more than the kind
  and name (parameters, a return type, a body, `extends`) **pins the signature**; a bare
  `export interface Receipt` only allows the name.

JSON: `{ "modules": [{ "name", "files": [...], "actors": [...], "interfaces": [{ "name", "signature"? }] }] }`,
validated at read time; an unknown shape is an invalid outline.

## Symbols and signatures

Only `.ts .tsx .mts .cts .js .jsx .mjs .cjs` files are parsed. Comments and string literals are
masked, and only top-level `export` declarations are read: functions, classes (header and non-private
member signatures), interfaces, type aliases, enums, `const/let/var` (type annotation or arrow-function
parameters) and `export { a as b }` lists. Signatures are compared as written, whitespace-normalised;
an inferred return type is not the same text as a written one. Other file types are checked by path only.

## Executed

`apps/orvlet-cli/packages/core/test/design-outline.test.ts` and `design-outline-runtime.test.ts`
(2026-11-02): 14/14 pass. They drive the real turn loop and the Write tool with a scripted
model that conforms (no report) and deviates (a `design` notice plus a `design_deviation` reminder,
files still written), a missing outline, a JSON outline, an outline edit, no setting and a per-turn
re-read.

## Limits

- Not exposed in a desktop/CLI settings surface: the session config field `designOutlinePath` is the
  only way in. No real-model or real Electron run was made for this row.
- Changes made only through `Bash` (a script that rewrites files) are not seen; only file-tool
  results that carry before/after contents are.
- The parse is lexical, not a type checker: re-exports of `*`, computed names and overloads are
  recorded by their text.
- Exposing the setting in the desktop/CLI settings UI is not part of this spec; the session config
  field is the contract.

## Acceptance scenarios

1. An outline declares module `billing` (`src/billing/**`) with `charge(amount: number): Receipt`.
   A scripted model writes `src/billing/charge.ts` exporting exactly that: no notice, no reminder.
2. The same model then writes `src/other/util.ts`, adds `export function refund()` to the billing
   file and changes `charge` to `charge(amount: string): Receipt`: the user gets a notice listing
   `file_outside_outline`, `new_public_interface` and `signature_changed`; the next model request
   contains the `design_deviation` reminder; the files were written (not blocked).
3. The next turn's request contains the outline reminder; an outline that is missing produces a
   `failed` notice and no reminder.
