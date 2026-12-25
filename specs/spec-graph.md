# Living spec graph

## Goal

Specs are markdown files the agent can search, read as a graph and keep honest. Files whose
frontmatter carries `id` and `type` are indexed into a graph (a `parent` tree plus `depends-on`,
`references` and `implements` links). The agent searches, reads, slices, creates, edits the
frontmatter of and validates that graph with dedicated tools, and the user sees it as a read-only
**Specs** tree in the workbench.

The graph model, the frontmatter editing and the skill text are adapted from JetBrains ThinkRail's
`packages/spec-graph` (Apache-2.0, Copyright 2026 JetBrains s.r.o., revision
`ebf5b9611c02aafb43cca936fe4e8d05d7f8997f`; `third-party/copied-components.json`, "JetBrains ThinkRail
spec-graph core and skill"). The tools, the store, implicit nodes and the Specs tree are Orvlet's.
Nothing is uploaded and no telemetry is added.

## Where the code lives

```text
packages/shared/src/spec-graph/            pure modules, no file access except store.ts's injected SpecFileSystem
  parse.ts graph.ts query.ts validate.ts   adapted from ThinkRail (Apache-2.0 headers kept)
  store.ts                                 asynchronous SpecIndex over an injected SpecFileSystem (adapted)
  implicit.ts                              implicit nodes (Orvlet)
apps/orvlet-cli/packages/contracts/src/tools/spec-graph.ts    tool schemas (zod)
apps/orvlet-cli/packages/core/src/tool/handlers/spec-graph*.ts  six handlers over the runtime's FileSystemPort
apps/orvlet-cli/packages/orvlet-guide-plugin/skills/spec-graph/SKILL.md   bundled skill
```

`@orvlet/shared/spec-graph` is imported by the agent runtime (`@orvlet/core`) and by
`packages/services`; the pure modules never import either. There are no `*Sync` file calls: the
runtime adapts its `FileSystemPort`, the Host adapts `node:fs/promises`.

## Node identity

A markdown file is an **explicit** node when its frontmatter has non-empty `id` and `type`. Fields:
`id`, `type`, `title`, `status`, `parent` (one id), `depends-on`, `references`, `implements`
(lists of ids), `covers`, `tags`. Any string is a valid `type`; the lifecycle values for `status` are
`draft`, `active`, `stale`, `done`, `deprecated` but are not enforced. Unknown frontmatter fields and
comments are kept by edits. The first file (in a stable, NFC-sorted walk) wins a duplicate id.

### Implicit nodes

Orvlet's own specs have no frontmatter and are not given any. A file that is not an explicit node is
indexed as an **implicit** node when it is a `.md` file under `specs/` or is named `SPEC.md`:

- `id` is the path without `.md`, minus a leading `specs/` (`specs/auto-commit.md` is `auto-commit`;
  `packages/x/SPEC.md` is `packages/x/SPEC`). `type` is `spec`. `title` is the first level-one
  heading outside a code fence, else the id.
- `references` are the relative markdown links (`[x](other.md#anchor)`, resolved against the file's
  folder) whose target is another indexed file. Links to files that are not indexed are ignored, so
  an implicit node never produces a dangling link. It has no `parent`.
- An explicit node with the same id wins; the implicit one is dropped (no duplicate is reported).
- Tool output marks implicit nodes (`implicit: true`, "(implicit)"). Frontmatter tools refuse them:
  `SpecEditFrontmatter` answers that there is nothing to edit and writes nothing.

The walk skips `node_modules`, `.git`, `dist`, `build`, `.claude`, `.superpowers`, `.gsd`,
`.mockups`, `.playwright-mcp` and `.orvlet`, and never follows symbolic links.

## Tools

All are built-in tools registered with the Full profile; none has a Host port. Output that carries
file text (ids, titles, snippets, paths) is wrapped as untrusted data like a Read result.

| Tool | Input | Result |
| --- | --- | --- |
| `SpecGrep` | `pattern`, `regex?`, `ignoreCase?` (default true), `type?`, `tag?`, `parent?`, `dependsOn?`, `limit?` (default 200) | `path:line: snippet` matches over the files that pass the metadata filters, `truncated`, count of searched specs |
| `SpecGet` | `id` | id, type, title, path, frontmatter, implicit flag, resolved links (dangling marked) and the specs linking to it |
| `SpecSlice` | `root`, `direction` (`subtree`, `ancestors`, `neighbors`), `depth?` (default 1, max 10), `edge?` (neighbors, default `depends-on`) | bounded nodes (300), edges and missing ids |
| `SpecCreate` | `file_path`, `id`, `type`, `title`, `status?`, `parent?`, `dependsOn?`, `references?`, `implements?`, `covers?`, `tags?` | creates the file with frontmatter and heading stubs; fails if the file exists or the id is used; warns about links that match no spec |
| `SpecEditFrontmatter` | `file_path`, `set?`, `remove?`, `addList?`, `removeList?` | rewrites the frontmatter block only |
| `SpecValidate` | none | dangling links, duplicate ids, parent cycles (each list capped at 100 with exact counts), node counts |

### Writes

`SpecCreate` and `SpecEditFrontmatter` are workspace writes with **the same approval as Write and
Edit**: permission `edit`, `needsApproval`, the `file_path` project path rules, the external-directory
ask for a path that resolves outside the project, the private-state guard, and plan-mode refusal.
They are listed with the other write tools for risk and path shapes
(`permission-capability-evaluation.ts`, `path-rule-matching.ts`, `external-directory-permission.ts`,
`private-state-permission.ts`).

- The path must be a root-relative `.md` path: no absolute path, drive or stream syntax, `..`, or
  ignored directory. The handler also resolves the existing part of the path and refuses one that
  lands outside the real workspace folder (a link out).
- `SpecEditFrontmatter` reads the file as bytes (UTF-8 only; other encodings are refused), changes
  only the frontmatter block, keeps comments, unknown fields, the file's line ending and a BOM, and
  copies every byte after the closing fence unchanged. The id cannot change and `id`/`type` cannot be
  removed. List fields change through `addList`/`removeList`. A change that leaves the file as it was
  writes nothing. The write is skipped with a message when the file changed since it was read.
- `SpecCreate` writes with an exclusive create, so an existing file is never replaced.

## Validation

`SpecValidate` reports exactly three things: **dangling links** (a link target that is no indexed
id), **duplicate ids** (several files with one id; the first keeps the node), and **parent cycles**
(a ring of `parent` links). A graph is valid when all three lists are empty and the lint of `specs/spec-lint.md` has no findings.

## Specs tree (workbench)

A read-only **Specs** tab in the side pane (added from the same menu as Find in files) lists the
graph as a `parent` tree. Each row shows the title, id, type, an `implicit` marker and badges for
problems (dangling link, duplicate id, cycle). A spec with no `parent`, or whose parent is not
indexed, is a root. Implicit nodes have no parent, so Orvlet's own specs appear as a flat sorted list
of roots. Selecting a row opens its file in the code viewer. The tree never writes.

- The UI reads it through `useSpecGraph` and `ISpecGraphService.graph` on the Local Host; the Host
  reads the files with `node:fs/promises`. The renderer imports no file access and no store.
- Remote workspaces (remote identity or remote session id) are not shown; the agent tools still run
  on the runtime's own file system. A path never merges with a remote workspace.

## Setting up a project from its code (bundled skills)

Row 2032. Three bundled skills in the Orvlet guide plugin (`skills/setting-up-a-project`, `skills/importing-a-codebase`, `skills/writing-specs`; adapted from ThinkRail's `packages/pi-thinkrail-workflow/skills/`, Apache-2.0 headers and modification notices kept, `third-party/copied-components.json`) turn a repository that has code and no specs into a first spec graph.

- **Dispatcher** (`setting-up-a-project`): detects whether a graph exists (a `goal-and-requirements.md`, `SPEC.md` files or `id`/`type` frontmatter; frontmatter-less `specs/` files are implicit nodes and do not count) and whether the repository has real code. A graph exists: offer a review or extension, never redo it. Empty repository: load `starting-a-new-project` and follow its infer-confirm-save interview (`specs/starting-a-new-project.md`); do not maintain a separate draft-at-the-end interview in this dispatcher. Code and no graph: follow `importing-a-codebase`.
- **Import flow** (`importing-a-codebase`): read agent files, docs, manifests and entry points first (`Glob`, `Grep`, `Read`); form a working model; interview only the gaps (one `AskUserQuestion` round: intent, the why behind non-obvious decisions, known limitations, which existing documents to adopt); draft top-down with `SpecCreate`: `goal-and-requirements.md` (root), `architecture.md` (`parent` the goal) and one `SPEC.md` per genuine module (`module-design`, `parent` its enclosing module or the architecture, `depends-on` only edges the code shows). Adopted documents get frontmatter in place with their content untouched. Every drafted spec is `status: draft`.
- **Gate.** The flow runs `SpecValidate` and fixes dangling links, duplicate ids and parent cycles until the graph is valid before it hands off; it then tells the user the drafts are new files in the Review pane, nothing is committed until the user approves, and a spec leaves `draft` only after the user's review.
- **Quality bar** (`writing-specs`): short, honest (only settled content, inferred content marked unconfirmed), on-rails (rationale only in specs, say each thing once, one spec per genuine boundary); the goal doc describes the product, not a plan.
- The skills are seeded with the plugin (`official-plugin-definitions.ts`) and listed for the single-file build (`sea-official-plugin-assets.mjs`). Nothing new runs outside the existing Spec tools and their Write/Edit approval path; spec text stays project data.

Executed (row 2032, 2026-10-26, branch `work/trG`; exact commands and counts in `docs/parity-workstreams/receipts/thinkrail-20261026/row2032/README.md`):
- `tests/import-codebase-skills-row2032.test.ts` 4 of 4 and `tests/spec-graph-skill-row2025.test.ts` 1 of 1 (discovery, seeds, notices, tool names, routing, validation gate).
- Real Electron run: `lane.sh app tr2032 -- node --import tsx tests/fixtures/import-codebase-real-app.row2032.mjs` PASSED, six checks (both skills loaded by the real runtime, SpecValidate 0 specs then a valid graph of four, parent and depends-on frontmatter at draft, Specs tree goal > architecture > modules, four untracked files and no commit).

Not run: a real (non-scripted) model following the skills on a real codebase; the AskUserQuestion interview round; adoption of existing documents; remote workspaces.

## Bounds and safety

- At most 4 workspace roots are cached per file-system port; unchanged files (same mtime and size)
  are not read again; file text is read only for search and for the Specs tree's first scan.
- A file larger than 4 MB is not indexed. Long lines are cut at 4,000 characters before a regular
  expression runs. An invalid regular expression is a failed call, not an exception.
- Spec text is project data. It cannot widen permissions, and the skill says so.

## Executed

Receipt: `docs/parity-workstreams/receipts/thinkrail-20261026/row2025/README.md`.

- `pnpm typecheck`, `pnpm lint`, `pnpm architecture:check`, `pnpm check:english`: pass.
- shared 15 + 3, services 2, core tool tests 7, skill 1, UI 4 tests: pass.
- SpecValidate over this checkout: 903 nodes (all implicit), 0 dangling, 0 duplicate, 0 cycles, 466 ms cold.
- Real Electron run (`tests/fixtures/spec-graph-real-app.row2025.mjs`, scripted model): passed.

## Not run

- Compact and minimal prompt profiles do not offer the tools (Full only).
- Real-app approval prompt for the writes (default mode applied edits; unit-tested).
- Remote workspace Specs tree and a real model; packaged app.
