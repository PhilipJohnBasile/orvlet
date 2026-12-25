# Citation check

## Goal

An agent's answer often points at code: `src/app.ts:42`, `lib/io.ts:10-14`, a Markdown link to
`util.ts#L7`, or a quoted code block. The citation check resolves each such reference against the
files of the task's workspace and marks it **verified**, **changed** or **not found**, so the user
can see at a glance which references still hold. It is deterministic and local: no model is
involved, nothing is sent anywhere and nothing is written. It makes no claim about whether the
answer is right, only whether the places it cites exist and say what it quotes.

## Ownership and data flow

```text
turn card / Refresh ─ UI hook (useCitationCheck) ─ IOrvletAgentService.checkCitations (Host)
   Host ─ `session/checkCitations` ─> the workspace's agent runtime (local or remote)
   runtime: stored messages → modelVisibleMessages → the assistant message → extract (pure)
            → resolve each path inside the workspace (real path) → read → judge (pure) → result
```

- **Pure logic**: `packages/shared/src/citation-check.ts` (`@orvlet/shared/citation-check`):
  extraction, judging, the wire schemas and the method name. No I/O.
- **Runtime method**: `session/checkCitations` in the agent runtime
  (`apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/citation-check-operation.ts`). The
  runtime that owns the workspace reads the files, so a remote workspace is checked by its remote
  host against its own files. Scripts and the CLI can call the same method.
- **Host**: `IOrvletAgentService.checkCitations` forwards to the runtime of the task's workspace
  (`buildWorkspaceRef`, so the route carries `workspaceIdentity` and `remoteSessionId`).
- **UI**: `packages/ui/src/citation-check/`. It keeps only the last result per turn in memory and
  calls the Host through the conversation's own services.

## Method

`session/checkCitations` params (zod, strict):

```ts
{ workspace: OrvletWorkspaceRef; sessionId: string; messageId?: string; answerText?: string; expectedRevision?: string }
```

- The session must exist and belong to the workspace: its stored key
  (`workspaceID?.trim() || path || directory`) must equal `workspace.workspaceKey`
  (`workspaceIdentity?.trim() || workspacePath`). A path alone never matches a remote identity, and
  a session of another workspace with the same path is refused ("This task does not belong to this
  project.").
- The stored messages are read through `modelVisibleMessages`, so private `!!` rows are never
  read. With `messageId`, that message must be an assistant message of the session. The renderer forwards its stored `assistantResponseId` as `messageId` where available. With
  `answerText`, the selected stored message must still contain the displayed text. Legacy rows without
  a message id select a unique matching assistant message; ambiguous duplicate answers are refused. Without either, the last assistant message that has text is used. Its text parts are joined (at most 200,000
  characters; the rest is ignored and `truncated` is set).
- Result (`version: 1`): `{ messageId, answerRevision?, checkedAt, citations: CitationCheckItem[], counts:
  { verified, changed, notFound }, truncated }` with

```ts
interface CitationCheckItem {
  id: string;                        // stable within the result: "c1", "c2", …
  kind: "reference" | "quote" | "knowledge";
  path?: string;                     // as written in the answer
  resolvedPath?: string;             // workspace-relative, "/" separators, only when it resolved
  line?: number; endLine?: number;   // as cited
  quote?: string;                    // the quoted text, at most 300 characters
  status: "verified" | "changed" | "not-found";
  detail: string;                    // one plain sentence, shown as the badge's explanation
  actualLine?: number;               // where a quote was found instead
  page?: number;                     // indexed PDF page
  knowledgeSource?: KnowledgeCitationSource; // verified collection, revision, hash, chunk and bounds
}
```

## What is a citation

Extraction reads the answer's text (Markdown source) in order and keeps at most 64 citations.

- **References**: a path followed by a line: `path:12`, `path:12-20`, `path:12:5` (column
  ignored), `path#L12`, `path#L12-L20` (in plain text, inline code or a Markdown link target). A path
  has at least one `/` or a file extension, uses only letters, digits and `_ . / @ + -`, and is not
  part of a URL with a scheme. Lines are 1–10,000,000; an end line before the start is swapped.
  Times such as `12:30` are not paths. A path without a line is not a citation.
- **Quotes**: a fenced code block of at least one non-blank line and at least 8 non-space
  characters. It is attached to a reference when its info string names one (```` ```ts src/a.ts:3 ````,
  ```` ```12:14:src/a.ts ````) or when the nearest non-blank line before the fence contains exactly
  one reference. An attached reference and its quote form one `quote` item. An unattached block is
  checked against the files the answer references; with no referenced file it is not a citation.
  An inline code span of at least 8 characters that contains a space or one of `( ) = ; { } < >`
  on the same line as exactly one reference quotes that reference.

## Judging

Paths resolve against the workspace root. An absolute path is used only when it is inside the
workspace. After `realpath`, the file must stay inside the real workspace root (a link leaving it is
treated as missing), be a regular file of at most 4 MiB and be text (no NUL byte in its first
8 KiB). Files that may contain secrets (`isSecretFilePath`: `.env`, private keys, credential files)
are never read. Quotes and file lines are compared line by line after trimming each line and
collapsing runs of whitespace; blank lines are ignored.

| Case | Status | Detail |
| --- | --- | --- |
| The file does not exist, is outside the workspace, is not text or is too large | not-found | "No such file in this project." / "Not a text file." / "The file is larger than 4 MiB." |
| The file may contain secrets | not-found | "Not checked: the file may contain secrets." |
| Reference, the cited lines exist | verified | "Line 42 exists (the file has 120 lines)." |
| Reference, the cited line is past the end | changed | "The file has only 30 lines." |
| Quote found starting within 3 lines of the cited line | verified | "The quoted code is at line 42." |
| Quote found elsewhere in the cited file | changed | "The quoted code is now at line 58." (`actualLine`) |
| Quote not in the cited file | changed | "The file no longer contains the quoted code." |
| Unattached quote found in a referenced file | verified | "Found in src/a.ts at line 7." |
| Unattached quote in none of them | not-found | "Not found in the files this answer references." |

## Presentation

- A finished turn (not running, not timeline-only) whose final answer contains at least one
  citation (the same pure extractor, run in the renderer on the answer text) shows a collapsible
  **References** card below the walkthrough. The last turn is checked when the card appears; older
  turns are checked when expanded. **Refresh** checks again.
- Collapsed: "References: 3 verified · 1 changed · 1 not found". Expanded: one row per citation
  with a text badge (`Verified`, `Changed`, `Not found`, never color alone), the path and line as
  written, the detail, and for a resolved file an **Open** button that opens the file at the cited
  line (or `actualLine`) through the workspace's file opener.
- A Host or runtime of an earlier build that does not know the method shows "This host cannot check
  references." and no retry.

## Failure semantics

Unknown session, another workspace's session or a non-assistant `messageId` fail with a plain
error that the card shows. A file read failure makes that citation `not-found` with the reason; it
never fails the whole check. Logs carry counts only, never paths, quotes or answer text.

## Verification

### Indexed knowledge evidence

Knowledge references use the tool's literal `path, page P, lines A–B` or `path, lines A–B`
format (singular `line` is accepted). They are checked only against successful, completed
`KnowledgeSearch` results persisted in model-visible assistant tool parts before the selected
answer in the same user turn. Assistant text cannot supply provenance. Old tool records without
provenance remain readable but are explicitly unverified; no transcript migration invents evidence.

The knowledge owner stamps each returned passage with its collection id, indexed source SHA-256,
chunk ordinal and opaque index revision after matching the ranked passage against `inspect`.
The runtime requests that exact chunk through an owning-Host reverse request. The Host validates
the runtime workspace binding and delegates to `IKnowledgeService.inspect`; it never reads an
arbitrary path. Revision, source hash, page, lines and text must all match. Removed/hidden sources,
changed indexes, unsupported old Hosts and fabricated references never receive a verified badge.
Verification means the indexed snapshot contains the retrieved passage, not that its claim is true
or that the source on disk is unchanged. The selected answer and preceding tool evidence are
hashed before checking and reread afterward; an edited/removed turn or changed workspace rejects
the result. Request-supplied revision fences also protect opening a previously checked result.

The conversation offers **Open indexed passage** for verified knowledge citations. The action
checks the stored turn again, then opens a bounded, literal passage view through the existing
knowledge service, using the exact collection, path, chunk ordinal and index revision. This
supports authorized global sources outside the workspace and PDF page/line coordinates without
granting arbitrary filesystem access or bypassing tool approvals. It shows indexed snapshot
metadata and the complete chunk; PDF binary rendering is not required for this indexed-text view.
The cited inclusive line range is highlighted within the chunk. PDF line numbers are local to the
displayed page. Highlighting wraps the indexed text without changing or omitting it.
Removed sources or index replacement refuse opening with a refresh message. Remote routing never
substitutes path-only identity; local knowledge inspection follows the Host's existing visibility
rules. UI request epochs invalidate checks/open operations on answer, task, workspace or service
change and on unmount; knowledge change events invalidate any displayed passage.

The session store remains the sole owner of transcript/tool provenance; the knowledge service
remains the sole owner of indexes. Renderer state contains only the current derived check/view.
No extra database, index, background job, network call, model call or source write is introduced.

Focused regression suites: `tests/knowledge-citation.test.ts` exercises real source/index and SQLite
provenance persistence across restart, stale revisions, revoked sources, private/failed/prior-turn
evidence, workspace refusal and edits during checks. PDF coordinates use an injected extractor.
`packages/ui/test/knowledgeCitation.test.tsx` renders navigation, literal content, stored-answer
rechecks, malformed/refused responses, close/change invalidation and late response rejection.
`packages/ui/test/knowledgeCitationHighlight-v153-row-1201.test.tsx` confirms the cited page-local
line range is highlighted while the complete indexed text remains unchanged and refuses to open a
malformed range outside the chunk.
`apps/orvlet-cli/packages/bootstrap/test/v4-knowledge-citation.test.ts` runs the real agent, tool
execution/persistence and reverse protocol against an isolated knowledge owner and scripted loopback
model. These checks do not qualify native PDF extraction, live remote transport or packaged Electron.

- `tests/citation-check.test.ts`: extraction (line forms, links, URLs and times ignored, fences
  with info strings, attachment to the preceding line, inline quotes, the 64 limit) and judging
  (every row of the table), plus the runtime operation over a scratch workspace: path escape with
  `..`, an absolute path outside, a symlink leaving the workspace, a secret file, a binary file, a
  session of another workspace refused, and a private `!!` message never read.
- `apps/orvlet-cli/packages/bootstrap/test/v4-citation-check.test.ts`: through the real agent, a
  scripted model on 127.0.0.1 answers with references and `session/checkCitations` marks them
  verified, changed and not found; a workspace key with a remote identity for the same path is
  refused.
- Real app: `pnpm exec tsx scripts/verify-citation-check.mjs` (`tests/fixtures/citation-check-ui.mjs`)
  runs the production desktop route (card → Local Host → runtime `session/checkCitations`) with a
  scripted model on `127.0.0.1`. It checks automatic checking with the verified, changed and not
  found badges, that Open opens the cited file, that Refresh reports a moved quote after an on-disk
  edit, and that the stored answer is rechecked after an app restart. Remote transport and
  knowledge-index citations are not exercised there.
- `packages/ui/test/citationCheck.test.tsx`: the card's summary, badges and Open target; the last
  turn is checked at once with the task's workspace identity, older turns only when expanded.
