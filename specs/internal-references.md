# Internal references: task://, knowledge://, skill://, agent://, issue://, pr:// and file://

## Goal

The model can point at another task, a knowledge document or a workspace file with a short
reference, read it with the Read tool, and the user can click the same reference in the
transcript. References never widen what the runtime can see: they are resolved inside the
runtime's own workspace and pass the same secret-file rules as plain paths. Reference: OMP's
internal URL router (`skill://`, `memory://`, …) that its Read tool understands.

## Forms

Parsed by `packages/shared/src/internal-references.ts` (`parseInternalReference`, pure):

| Reference | Meaning |
| --- | --- |
| `task://<session id>` | Another task of this workspace (letters, digits, `-`, `_`; at most 200). |
| `knowledge://<collection>/<document path>` | A document of a knowledge collection visible from this workspace. The collection is its id or name (percent-encoded when needed); the path is the document's absolute path (`knowledge://handbook/Users/me/handbook/intro.md`) or a unique ending of it (`knowledge://handbook/intro.md`). |
| `skill://<name>` | A skill the Skill tool can load in this workspace (plugin-qualified names such as `plugin:skill` included). |
| `agent://<name>` | An agent profile offered to this task (the profiles the Agent tool lists). |
| `issue://<number>` | An issue in the GitHub repository configured for this workspace. |
| `issue://<owner>/<repo>/<number>` | An issue in the named repository, only when it exactly matches the workspace's configured GitHub repository. |
| `pr://<number>` | A pull request in the GitHub repository configured for this workspace. |
| `pr://<owner>/<repo>/<number>` | A pull request in the named repository, only when it exactly matches the workspace's configured GitHub repository. |
| `file://<absolute path>` | A file inside the workspace root (`file://localhost/…` is the same). |

References are at most 4,096 characters; control characters and `.`/`..` path parts are refused;
`file://` on another host is refused. Skill and agent names are 1–128 characters of letters,
digits, `:`, `_`, `.` and `-`, start with a letter or digit and have no empty `.` part.

Issue and pull request references are read-only GitHub lookups through the owning Local Host and
its existing authenticated GitHub services. They require a GitHub repository configured for this
workspace; a qualified reference must name that exact repository. They never infer a remote
workspace identity from a matching filesystem path, prompt for or fabricate credentials, or pass
credentials to the model. The Host validates the request against its bound workspace and repository.
Returned GitHub text is untrusted input and is marked as such before it reaches the model. A missing
Host capability or unavailable authenticated GitHub service fails clearly; there is no fallback,
retry or cache. These references cannot create, edit, close, merge or otherwise mutate GitHub data.
Read and Grep give these Host-backed lookups a bounded 60-second tool budget so the owning Host's
45-second protocol lookup can finish with time for result validation and formatting. This longer
budget applies only to `issue://` and `pr://` references; ordinary file reads, local references and
other tools retain their own timeout policies. The Host lookup remains capped at 45 seconds, and
existing cancellation behavior remains in force.

## Read tool

- **`file://`** is resolved in the Read tool's `resolveInput`, before hooks, permission rules and
  the secret-file check: the path must be the workspace root or inside it (`isPathInsideRoot`),
  otherwise the call fails with "A file:// reference must point inside the workspace". After that
  the input is an ordinary absolute path, so every Read rule (including "Files that may contain
  secrets", `specs/tool-approvals.md`) applies unchanged.
- **`task://`** reads the session from the runtime's session store and returns a bounded transcript
  (the same local material `ReadSessionContext` builds, at most 60,000 characters). A task whose
  directory is not inside this runtime's workspace root is reported as not found, so another
  project's task cannot be read by guessing its id. Read-only; no approval (like Read).
- **`knowledge://`** asks the owning Host (`interaction/readKnowledgeDocument`, runtime-validated
  params and response in `packages/shared/src/knowledge.ts`). The Host accepts only the runtime's
  own workspace (like `interaction/searchKnowledge`), resolves the collection among those visible
  from it (`specs/knowledge-collections.md`; none for a remote workspace), finds the indexed
  document (exact path, or the only document whose path ends with the given one), and returns a
  text file read again from disk or a PDF's indexed text page by page, at most 200,000 characters.
  A path that may contain secrets (`isSecretFilePath`, also after `realpath`) is refused by the
  agent before asking and by the Host; the Host also refuses a file with several hard links outside
  `node_modules` (`hardLinkMayExposeSecret`, as the knowledge indexer does). A Host without the method answers `-32601` and the read
  fails with "Knowledge documents are not available on this Orvlet host."; nothing is retried.
- **`skill://`** loads the skill through the runtime's `SkillPort` (the same discovery and roots as
  the Skill tool, at most 100,000 bytes, the Skill tool's limit) and returns its text under a heading with its source and
  base directory. An unknown name fails with "No skill <name> is available in this workspace."
- **`agent://`** returns the named agent profile of this task (the subagent profiles registered
  with the Agent tool): description, source, tools, MCP servers, skills, model and its system
  prompt. A profile not offered to this task is reported as not found.
- **`issue://`** and **`pr://`** read the issue or pull request title, state, URL and body through
  the workspace's owning Host and existing GitHub authentication. Pull request author is included
  when the GitHub service returns it. The body is bounded to 128 KiB and wrapped as untrusted text.
  Only the configured repository is readable.
- The Read description tells the model about the forms and asks it to use them when it mentions
  tasks, knowledge documents, GitHub issues or pull requests, or files, so the user can click them.

## Grep tool

- `path` may be a `task://`, `knowledge://`, `skill://`, `agent://`, `issue://` or `pr://` reference. The reference is
  read exactly as Read reads it (same scope and secret rules) and its lines are searched in
  memory with the pattern (`-i`, `multiline`, `-A`/`-B`/`-C`, `-n`, `head_limit`, `offset`
  honored; ripgrep syntax JavaScript rejects is searched literally). Output modes: `content`
  (`<reference>:<line>:<text>`, line numbers of the Read output), `count`
  (`<reference>:<n>`) and `files_with_matches` (the reference when it matches).
- `file://` becomes its path and the search continues as an ordinary Grep of that path.

## Transcript

Assistant Markdown links with these references are clickable (`resolveInternalReferenceLink` in
`packages/ui/src/lib/internalReferenceLinks.ts`):

- `task://<id>` opens that task in the conversation's own project through the normal task
  selection path (the same window request notifications use). It never opens a task of another
  workspace.
- `knowledge://…` opens the document in the file viewer, only in a local conversation (a remote
  conversation has no knowledge collections).
- `file://…` keeps using the workspace file links (`specs/composer-context-references.md`).

## Verification

- `tests/internal-references.test.ts`: parsing (valid forms, encoding, dot parts, control
  characters, other hosts), workspace containment, the transcript resolver's scope, and the Host's
  collection and document resolution with a secret path refused.
- `apps/orvlet-cli/packages/core/test/skill-agent-references.test.ts`: `skill://` and `agent://`
  parsing and reading, missing names, and Grep over skill, agent and task references (content,
  context lines, count, file list, another workspace's task refused).
- `apps/orvlet-cli/packages/core/test/read-internal-references.test.ts`: `file://` resolution inside
  and outside the workspace, `task://` inside and outside the workspace, `knowledge://` through a
  fake port, unavailable Host, secret document refused.
- `apps/orvlet-cli/packages/core/test/github-internal-references.test.ts`: issue and pull request
  parsing, Read and Grep through the Host port, bounded untrusted response handling, and missing or
  unavailable references.
- `apps/orvlet-cli/packages/bootstrap/test/github-reference-port.v153.test.ts`: protocol request
  carries the workspace binding and maps an older Host's missing method to an unavailable feature.
- `packages/services/test/githubReferenceRead.v153.test.ts`: existing authenticated GitHub services,
  repository equality, workspace identity and body-size bound.

## `attachment://` — a file attached in another task (row 2482)

`attachment://<session id>/<file name>` (Read) returns a text file that was attached in another task of this workspace;
`attachment://<session id>` lists that task's attachments (name and type). Rules:
- **Permission, every time.** A Read of another task's attachment (or its list) always asks the user (`read.attachment.crossSession`, `alwaysAsk`,
  applied after every other decision like the secret-file ask: a deny stays a deny, no rule, hook or mode answers it silently, no "always allow").
  The ask names the file and the task. Reading the current task's own attachments never asks.
- **Scope.** Only tasks of this workspace (a task of another project is "not found"); private shell rows are not visible; names are file
  names, never paths.
- **Content.** Text files (and JSON, XML, YAML, Markdown) up to 100,000 characters, wrapped as untrusted text; images and documents return a
  note that they are shown to the model by the task that owns them.
- **Tool log.** The access is an ordinary Read call: it appears in the task's transcript and tool log with the reference and the user's decision,
  and the result starts with "read with the user's permission".
Code: `parseInternalReference` (shared), `handlers/read-attachment-reference.ts`, `executor/cross-session-attachment-permission.ts`
(wired in `permission-flow.ts` and `permission-input-recheck.ts`). Tests: `core/test/cross-session-attachment.row2482.test.ts`;
real app: `tests/fixtures/cross-session-attachment-real-app.row2482.mjs`.
