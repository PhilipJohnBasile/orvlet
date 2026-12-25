# LaTeX paper workspace

Ledger row 1481 ("Multi-file scientific writing and citation workspace"). A local facility for a
multi-file LaTeX paper in a project folder: project graph, bibliography, figures, compile
diagnostics, citation search, equation conversion, a source-preserving reference repair, voice
editing from a recording, and reviewable coauthor comments that round-trip through a portable
review bundle.

It is a local-first project facility (`specs/standalone-desktop.md`). It makes no network request
beyond loopback, uses no account, and never contacts a citation or publishing service. Citation search covers only the
project's own `.bib` files.

## Ownership

- Pure rules live in `packages/shared` and do no I/O:
  - `latex-paper-bibtex.ts`: BibTeX parsing (`@string` macros, braces, quotes, concatenation) and
    local citation search.
  - `latex-paper-scan.ts`: comment/verbatim masking, argument reading, key lists and nearest-key
    suggestions.
  - `latex-paper-project.ts`: the include graph, labels, references, citations, figures,
    environment and brace balance, and the diagnostics list.
  - `latex-paper-repair.ts`: the single-span repair planner and its byte-exact edit check.
  - `latex-paper-math.ts`: equation conversion (LaTeX math to MathML, Unicode math to LaTeX).
  - `latex-paper-render.ts` (with `latex-paper-render-parts.ts` and
    `latex-paper-render-environments.ts`): the structural compile from the analyzed project to one
    HTML document.
  - `latex-paper-comments.ts`: the comment store schema, anchor resolution, and review-bundle
    export/merge.
  - `latex-paper-dictation.ts`: transcript-to-LaTeX escaping and the single-span dictation planner.
- The single owner of paper state on disk is the CLI command `orvlet paper`
  (`apps/orvlet-cli/packages/cli/src/paper-command.ts`, I/O in `paper-store.ts`, transcription in
  `paper-dictation.ts`). It is a light command: no agent runtime and no session store are loaded,
  and only `dictate` runs a model (the user's Whisper checkpoint in a private loopback engine).
- Paper state lives in `<project>/.orvlet/paper/`:

| Path | Written by | Notes |
| --- | --- | --- |
| `comments.json` | `paper comment add/reply/resolve/reopen/import` | The comment store. Replaced atomically (temporary file, then rename). |
| `backups/<timestamp>/<relative path>` | `paper repair --apply`, `paper dictate --apply` | Byte-exact copy of each file before a repair. Created exclusively; never overwritten or deleted by Orvlet. |

Build output goes to `<project>/build/` by default (`--out` changes it): `paper.html` and
`compile-log.json`. Sources are never written by `check`, `build`, `cite` or `comment`; only
`repair --apply` and `dictate --apply` write a source, one span at a time.

## Project loading

The project directory is `--cwd <dir>` anywhere before `--` (default: the current directory). The root file is `--root`, or
`main.tex`, or else the single `.tex` file whose masked text contains `\documentclass`. Two or more
candidates without `--root` is a usage error naming them.

The CLI loads every `.tex`, `.bib`, `.sty`, `.cls` and `.bbx` text file below the project (skipping
`.git`, `node_modules`, `.orvlet` and the output directory), at most 2,000 files and 8 MiB of text,
and lists every other file path for figure resolution. Exceeding a bound is an error, never a
silent truncation. Symbolic links are not followed.

Text files are read as bytes. Valid UTF-8 (a byte-order mark included, which stays part of the
text) is decoded exactly. A file with any invalid UTF-8 sequence (for example a Latin-1 `.tex`) is
still loaded for analysis and rendering through a lossy decoding (U+FFFD for each invalid byte) and
gets a `non-utf8-source` warning at its first invalid byte, but it is never rewritten: `repair`
refuses it (see "Repair"). The SHA-256 values in the compile log and in review bundles are of the
bytes on disk.

## Analysis

Comments (`%` to the end of the line, not `\%`) and `verbatim`, `Verbatim`, `lstlisting`,
`minted` and `comment` environments are masked with spaces, so offsets, lines and columns still refer
to the original bytes.

- `\input{}`, `\include{}` and `\subfile{}` resolve relative to the root file's directory, adding
  `.tex` when there is no extension. Inclusion is depth-first in source order.
- `\bibliography{a,b}` adds `.bib`; `\addbibresource[...]{x.bib}` takes the path as written.
- `\includegraphics[...]{p}` resolves `p`, then `p` with `.pdf`, `.png`, `.jpg`, `.jpeg`, `.eps`,
  `.svg`, in the root directory and every `\graphicspath{{dir/}...}` directory.
- `\label{}`, `\ref`-family (`ref`, `eqref`, `autoref`, `cref`, `Cref`, `pageref`, `nameref`, with
  comma lists for `cref`), and `\cite`-family (`cite`, `citep`, `citet`, `citealp`, `citeauthor`,
  `citeyear`, `parencite`, `textcite`, `autocite`, `footcite`, `nocite`; starred forms and up to two
  optional arguments) are recorded with the exact span of each key.

Diagnostics have a stable id `<code>@<file>:<line>:<column>`, a severity, the file, 1-based line and
column, a message, and, for key/path tokens, the exact span and suggestions:

| Code | Severity | Condition |
| --- | --- | --- |
| `missing-input` | error | an included `.tex` file does not exist |
| `include-cycle` | error | a file includes itself directly or indirectly (not expanded again) |
| `missing-bibliography` | error | a bibliography file does not exist |
| `missing-figure` | error | no candidate path for `\includegraphics` exists |
| `undefined-citation` | error | a cited key is in no loaded bibliography |
| `undefined-reference` | error | a referenced label is defined nowhere in the included files |
| `duplicate-label` | error | a label is defined twice (second definition reported) |
| `duplicate-bib-key` | error | a bibliography key appears twice |
| `bib-parse` | error | a bibliography entry cannot be parsed |
| `unbalanced-environment` | error | `\end{x}` without `\begin{x}`, a mismatch, or an unclosed `\begin` |
| `unbalanced-braces` | error | an unmatched `{` or `}` in a `.tex` file |
| `unknown-math-command` | warning | a math command the equation converter does not know |
| `non-utf8-source` | warning | a loaded text file is not valid UTF-8 (position of the first invalid byte) |
| `unused-bib-entry` | info | a bibliography entry that is never cited (`\nocite{*}` cites all) |

Suggestions are the existing keys (labels, bibliography keys, or existing files with the same base
name) within Damerau-Levenshtein distance `max(2, floor(length / 3))`, nearest first.

## Compile

`orvlet paper build` is a structural compile, not TeX typesetting. It expands the include graph in
place, numbers sections, figures and tables (at `\caption`) and equations (one number per
`equation`/`multline`, one per row of `align`/`gather`/`eqnarray`; starred forms, `\nonumber`
and `\notag` are unnumbered), resolves `\ref` to numbers (unresolved:
`??`, as LaTeX prints), numbers citations in first-citation order (unresolved: `[?]`), converts math
to MathML, renders figures as `<figure>` with `<img>` paths relative to the output file, renders the
cited bibliography as a References section, and lists open review comments at the end with their
anchor state. Unknown commands keep their argument text. All user text is HTML-escaped.

`compile-log.json` (`object: "orvlet.paper-compile-log"`, `version: 1`) records the root, the
included files in order with SHA-256 hashes, the counts (files, labels, references, citations,
bibliography entries, figures, equations), and every diagnostic. Exit status is 0 without
error-severity diagnostics, otherwise 1 (the HTML is still written so the problem is visible, as a
TeX run writes output with `??`). Usage errors exit 2.

No TeX engine is required or invoked. A PDF from `pdflatex`, `xelatex`, `lualatex` or `tectonic`
is out of this command's scope; the source tree stays a normal LaTeX project the user can typeset
with their own toolchain.

## Citation search

`orvlet paper cite search <query> [--limit n] [--json]` ranks the project's bibliography entries.
The query is split into lowercase word tokens; each token scores 8 for an exact key, 4 for a key
prefix, 3 for an author last-name word, 2 for a title word, 2 for an exact year and 1 for a venue
word. Entries need every token to match something. Ties sort by key. Each result shows the
`\cite{key}` to paste. Nothing is fetched.

## Equation conversion

`orvlet paper equation <expr> [--from latex|unicode] [--display]`:

- `latex` (default) to MathML: identifiers, numbers, operators, `^`, `_`, `\frac`, `\dfrac`,
  `\tfrac`, `\sqrt[n]{}`, Greek letters, large operators with limits, `\left`/`\right`, accents
  (`\hat`, `\bar`, `\vec`, `\tilde`, `\dot`), font commands (`\mathrm`, `\mathbf`, `\mathit`,
  `\mathbb`, `\mathcal`, `\text`), named functions and `&`/`\\` rows as `<mtable>`. An unknown
  command becomes `<merror>` and a warning; it is never dropped silently.
- `unicode` to LaTeX: Greek letters, operators and relations (`≤ ≥ ≠ ≈ × · ± ∞ ∂ ∇ ∈ ∑ ∏ ∫ → ⇒ ∀ ∃`),
  superscript and subscript digits and `√x` / `√(…)`.

## Repair

`orvlet paper repair <diagnostic-id> [--to <value>] [--apply] [--json]` repairs one
`undefined-citation`, `undefined-reference`, `missing-figure` or `missing-input` diagnostic. The
replacement is `--to` or the first suggestion; it must be an existing key or file, otherwise the
repair is refused. Without `--apply` it prints the planned edit (file, line, old and new line) and
writes nothing.

A repair in a file that is not valid UTF-8 is refused, with or without `--apply`, and nothing is
written: rewriting decoded text would replace its other bytes. Convert the file to UTF-8 first.

With `--apply`:

1. The project is re-analyzed and the diagnostic must still exist with the same span and text. The
   file's bytes are read again; they must be valid UTF-8 and decode to the analyzed text, and the
   span must start and end on character boundaries of those bytes.
2. The original bytes are copied, as bytes, to `.orvlet/paper/backups/<timestamp>/<file>` with
   exclusive create, and the copy is read back and compared with them.
3. The new text is the original with only that span replaced; it is written to a temporary file in
   the same directory and renamed over the source.
4. The written bytes are read back and compared as bytes: everything before and after the span must
   be byte-identical to the original. On mismatch the original bytes are restored and the command
   fails.
5. The project is re-analyzed and the remaining diagnostics are reported.

Only one file and one span change. Other files are not touched. Comments anchored in that file are
re-resolved from their quotes on the next read; nothing in `comments.json` changes.

## Review comments

A comment is anchored to an exact quote in one source file plus up to 32 characters of prefix and
suffix context and the line where it was made. Authors are self-declared names (1 to 80
characters); Orvlet has no accounts and does not authenticate them. Bodies are 1 to 4,000
characters and are immutable; a correction is a reply.

- `paper comment add --file <f> --quote <text> --author <name> --body <text> [--occurrence n]`
  fails unless the quote occurs in the file; with several occurrences, `--occurrence` (1-based) is
  required.
- `paper comment reply <id> --author <name> --body <text>`
- `paper comment resolve <id> --author <name>` / `paper comment reopen <id> --author <name>`
- `paper comment list [--all] [--json]` shows open comments (all with `--all`), each with its anchor
  state: `anchored` (quote at the recorded line), `moved` (found elsewhere: line updated in the
  output only), or `orphaned` (quote no longer in the file). Resolution prefers the occurrence with
  the longest matching prefix plus suffix, then the one nearest the recorded line.
- `paper comment export <bundle.json>` writes a review bundle
  (`object: "orvlet.paper-review-bundle"`, `version: 1`) with every comment and the SHA-256 of each
  anchored file. It refuses to overwrite an existing file.
- `paper comment import <bundle.json>` validates the bundle and merges it: unknown comments are
  added; for known ids, replies are unioned by id, and the status with the later `statusChangedAt`
  wins (ties keep the local state). A comment id whose file, quote or body differs is a conflict:
  the import is refused and nothing is written. Importing the same bundle twice changes nothing.

The store and bundle are validated with zod at every read; an invalid file is an error naming the
path, never replaced.

## Voice editing

`orvlet paper dictate --file <f> --audio <recording> (--after <quote> | --replace <quote>)
[--occurrence n] [--whisper <folder>] [--language <code>] [--apply] [--json]` edits one source from a
recording:

1. The file must be a loaded, valid UTF-8 text file of the project, and the quote must occur in it
   (with several occurrences, `--occurrence` is required). These are checked before anything is
   transcribed.
2. The recording is a regular WAV, MP3, M4A, AIFF, FLAC or CAF file of at most 25 MiB. It is read
   from disk: `dictate` never starts the voice helper and never opens a microphone, so it needs no
   macOS permission. A live dictation is recorded first by any tool the user likes.
3. The Whisper checkpoint is `--whisper` (an absolute folder: CTranslate2 `model.bin` or original
   `model.safetensors`), else the one chosen in Orvlet's Settings → Voice
   (`voiceWhisperModelPath` in the desktop settings file the CLI's voice input reads). Without one
   the command fails and names both options. Nothing is downloaded.
4. The CLI starts a private Orvlet Engine with the launcher of `specs/cli-voice.md` ("Private
   engine": `ORVLET_ENGINE_EXECUTABLE` or the installed app's engine, a random in-memory token,
   127.0.0.1 only), uploads the recording to its `POST /v1/audio/transcriptions` with the checkpoint
   folder as `model` (`specs/voice-silero-whisper-v153-row1124.md`, "File transcription") and stops
   the engine when the answer arrives. Audio and transcript never leave the Mac. Any transcription
   failure exits 1 with one line and writes nothing: an engine refusal names its status and message,
   a timeout says "Transcription timed out", and any other error (a refused loopback connection, an
   engine that exits) says "Transcription failed: <reason>", never a raw stack trace.
5. The transcript becomes literal LaTeX: whitespace collapses to single spaces, control characters
   are dropped and `\ { } % & # $ _ ~ ^` are escaped, so speech can never start a command, a group,
   a comment or math. An empty transcript writes nothing ("Nothing was heard"). At most 4,000
   characters are inserted.
6. `--after` inserts the text right after the quote (with a separating space when the quote does
   not end in whitespace, and one after it when a letter or digit follows); `--replace` replaces the
   quote.
7. Without `--apply` the transcript and the planned line change are printed and nothing is written.
   With `--apply` the edit goes through the same byte-exact path as a repair (steps 1 to 5 of
   "Repair": backup, temporary file and rename, byte-level read-back, restore on mismatch) and the
   remaining errors are reported.

## Collaboration

Live multi-user editing is the existing co-edit session (`specs/collab.md`,
`specs/collab-coediting-multi-guest-row1247.md`, ledger row 1247): the host opens a paper source in
the desktop file editor and co-edits it with up to four guests; the host's save writes the
converged text. The paper command needs nothing special for that file: it reads whatever bytes are on
disk, so `check`, `build`, `repair` and comment resolution work on the converged file exactly as on
any edit. Comments made before the session re-resolve from their quotes (`moved` when other authors'
lines shift them, `orphaned` when an author deletes the quote), and a repair after the session is
the same single-span backed-up edit, whose first backup is the converged save. The real-path case
is `tests/fixtures/paper-collab-real-app.mjs` (built app as host, two scripted loopback guests, built
CLI). Co-editing across two physical devices remains row 1247's owner-only acceptance and is not
claimed here. Asynchronous coauthor review is the export/import bundle above, carried by whatever
the authors already share (a Git repository, a shared folder, email). Neither TeX typesetting to PDF nor a desktop interface for
the paper workspace is part of this command.

## Verification

- `apps/orvlet-cli/packages/cli/test/latex-paper.row1481.test.ts`: the pure rules and the command
  against a synthetic multi-file paper, including the non-UTF-8 refusal, byte-exact repair with a
  BOM and multi-byte text, and `dictate` with an injected transcriber.
- Receipt: `docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1481/README.md`
  (built CLI run on the same fixture; `scripts/voice-real-path.sh` for voice editing with a real
  Whisper checkpoint in the private engine and for the non-UTF-8 refusal).
- Executed for the follow-up (2026-10-11): the targeted test file (21/21; the non-UTF-8 test failed
  against the earlier source), `pnpm typecheck`, `pnpm lint` (0 errors), `pnpm architecture:check`,
  and the built-CLI voice run with `Systran/faster-whisper-base` in the private engine from a `say`
  recording. Not run then: live collaboration, dictation from a live microphone, TeX/PDF
  typesetting (no TeX engine) and any desktop UI (none exists).
- Executed for the second follow-up (2026-10-11): the targeted test file (22/22; the new
  transcriber-failure test failed before the fix with the raw `fetch failed` TypeError), and
  `tests/fixtures/paper-collab-real-app.mjs` on the built app and CLI (two runs, both exit 0; the second after moving helpers into `paper-collab-helpers.mjs` and rebuilding the CLI): host CodeMirror
  plus two loopback guests converged on `sections/results.tex` (823 characters, 583 ms in the second run), the host
  saved it, and the built CLI found the 4 errors on the converged lines, resolved 3 earlier comments
  (moved, orphaned, anchored), applied 4 single-span repairs (first backup byte-identical to the
  save) and ended with 0 errors. Not run: co-editing across two physical devices (row 1247, owner
  devices), dictation from a live microphone, TeX/PDF typesetting and any paper-specific desktop UI.
