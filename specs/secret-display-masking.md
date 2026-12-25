# Secrets masked in shown commands, output and replayed history

## Goal

Tokens, keys and passwords that appear in a shell command, in tool output or in a task's recorded
history are not shown in clear on screen by default: a screen share, a screenshot or someone
looking over the user's shoulder should not see them. The user can reveal them on purpose.

Masking is **display only**. It never changes what runs, what is stored, what the model receives or
what an approval reviewer judges.

The desktop conversation renderer builds a separate display projection of each tool row. The
recorded row remains the source of truth; no redacted value is written back to session state or sent
to a tool. A confirmed reveal switches only that card's projection back to its original values.

Within one card projection, repeated detection of identical text may reuse its result. Contextual
checks include the field name. The cache is discarded when the projection returns.
Find checks complete arguments, raw argument text, output and error before indexing. If any
exceed the masking window of 32,768 characters or argument traversal is incomplete, index
only the tool name. A variable reference at the end of a long string can mark an earlier
value as secret. A skipped argument can also identify a sensitive echo elsewhere in a card.

## What is masked (`@orvlet/shared/secret-display-mask`, pure)

- Detection is the privacy filter's `secret` category (`specs/privacy-filter.md`, "Detection"):
  private key blocks, `Bearer`/`Basic`/`Token` credentials, `sk-`/`pk-`/`rk-` keys, GitHub, Slack,
  AWS, Google, GitLab, Hugging Face, npm, PyPI, DigitalOcean, Shopify and Square tokens, JWTs, the
  password of `scheme://user:password@host`, and the value of `.env`/JSON/YAML assignments whose
  name says it is a secret. One detector, so display, the privacy filter and its measured
  precision stay in step.
- Only the value is replaced, with `••••••••`; the name, the rest of the command and the output
  stay readable (`curl -H "Authorization: Bearer ••••••••" https://api.example.com`).
- A secret-named shell flag with an explicit `=` accepts a literal value beginning with `-`:
  `databasecli --password=-alpha123` displays as `databasecli --password=••••••••`. A
  whitespace-delimited `--password --verbose` has no literal password value, so the next flag
  stays unchanged. Names, delimiters and surrounding quotes remain readable; variable references,
  placeholders and non-secret flags keep their existing behavior.
- Detection runs on a normalized view of the text, and masks are applied to the original text:
  terminal escape sequences (ANSI CSI/OSC colour and cursor codes) and zero-width characters
  (U+200B–U+200D, U+2060, U+FEFF, soft hyphen) are skipped, and full-width ASCII forms
  (U+FF01–U+FF5E, including the full-width colon) and the ideographic space are read as their
  ASCII equivalents. A coloured `password=…`, a name split by a zero-width space or written in
  full-width letters is therefore masked. Escape codes outside a masked value are kept.
- Shell-oriented display rules in addition to the shared detector, each masking only the value:
  - `NAME=value` and `NAME = value` (spaces or tabs around `=`), after `export`, a separator, an
    opening quote, a literal escape sequence `\n`, `\r` or `\t` (a `printf 'ok\nAPI_TOKEN=…\n'` string
    prints the assignment on its own line), or at the start. A letter `n`, `r` or `t` without the
    backslash is not a boundary, so `returnTOKEN=…`-style text inside a word is not treated as one. The value may be double-quoted with backslash escapes and line
    breaks, single-quoted across lines, a backtick command, or unquoted with backslash-escaped
    spaces. When the assignment opens a quoted argument (`echo "password=abc def"`), the value runs
    to the matching closing quote. An unquoted value stops at `;`, `&`, `|`, whitespace and quotes,
    so `PASSWORD=value;echo hi` keeps `;echo hi` readable; a shared-detector value that ran over a
    shell separator followed by a command word and a space is cut at that separator.
  - URL query parameters with a secret name or `key`, `sig`, `signature` or `auth`
    (`?token=…`, `&api_key=…`, `access_token=…`), up to the next `&`, `#`, whitespace or quote.
  - The password of `curl`/`wget` `-u user:password` / `--user` / `--proxy-user` (other commands'
    `-u` such as `docker run -u 1000:1000` stay readable), and `mysql`/`mariadb`
    family `-p<password>` attached to the flag.
  - A secret name followed by whitespace and a random-looking literal (`password Zq7x…`,
    `set password Zq7x…`); this space-separated form requires the same random-looking test as the
    privacy filter's assignments, so prose such as `password manager` stays readable.
  - After a spaced `=` (`name = value`, `const name = value`, `$name = value`), only a literal is
    a value: a quoted string, or a bare random-looking run. A call, an index, a member access
    chain or a plain identifier (`createToken(user)`, `request.form["password"]`,
    `process.env.API_KEY`) is code and stays readable.
  - Passwords that known commands take as ordinary arguments, found by a linear shell-word scan
    (no backtracking): `redis-cli -a`, `sshpass -p`, `docker`/`podman`/`helm … login -p`,
    `htpasswd -b … file user password` (`-nb user password`), a here-string after
    `--with-token`/`--password-stdin`, and `echo`/`printf` arguments piped into a command with one
    of those flags. A `$variable` or `-flag` there is not a value.
  - `Cookie:` masks every cookie value; `Set-Cookie:` masks the cookie's own value, not its
    attributes. URL fragments (`#access_token=…`) and parameters whose name ends in `signature`
    (`X-Amz-Signature`) are masked like query parameters.
  - Config values: a YAML/JSON value on the indented line after a secret-named key (a `|` or `>`
    block masks all its indented lines), XML `<password>…</password>` and
    `<add key="ApiKey" value="…"/>`, `password => '…'`, npm's `//registry/:_authToken=…`,
    `--from-literal=password=…`, ANSI-C `$'…'` values, and a variable that a secret-named
    assignment reads (`x="…" password=$x`).
  - The normalized view also reads Cyrillic and Greek letters that look like Latin ones as those
    Latin letters (`passwοrd` with a Greek omicron) and `%3D` as `=`.
  - More command arguments: `zip`/`unzip -P`, `7z -p<pw>`, `az login -p`, `twine -p`,
    `ssh-keygen -N`/`-P`, `vault login <token>` (not `key=value` method fields), and a
    random-looking literal `echo`ed into `base64`. `psql -W` takes no value and is left alone.
    `Authorization: Digest … response="…"` masks the response.
  - `name: value` is not masked when the value is code or a type (`password: z.string()`,
    `secret: string`, `apiKey: options.apiKey`), as for a spaced `=`.
  - Every rule is linear in the input length. In the shared detector (also used for model-bound
    privacy filtering), the quoted-assignment and URL-credential patterns now start only at the
    beginning of a run of name or scheme characters, skipping a leading `-`/`.` (`--password="…"`,
    `.secret = '…'`) and allowing a digit-led name (`1password="…"`), so every value the earlier
    patterns found is still found. Before, each position inside a long run was retried, which
    took about 50 seconds on 200,000 characters. `tests/privacy-filter-quoted-assignment.row1396.test.ts`
    holds these forms and the timing bound.
  - Display secret names are the privacy filter's names plus names whose last word is `pass`,
    `pwd`, `pw` or `pat` (`db_pass`, `GITHUB_PAT`) and names ending in `secretkeybase`
    (`secret_key_base`). The privacy filter's own names and precision are unchanged.
- `maskSecretsForDisplay(text)` returns the masked text and how many values it masked. Text is
  masked before it is shortened for display, so a truncated line never shows the start of a secret.
- Generic tool cards apply the same sensitive-field detector to finite numeric JSON values as to
  strings. A numeric password or key under a secret-named path is masked in its display projection
  and contributes to the confirmed reveal notice. Matching text in a title or another field follows
  the existing repeated-string policy. Ordinary numeric fields keep their number type, including
  counters equal to a sensitive numeric value; booleans, nulls and values below the detector's
  existing threshold keep their behavior. The original row and all execution, storage, model and
  approval inputs remain unchanged.

## Where

| Surface | Masked |
| --- | --- |
| Desktop shell card (`ToolCallBlocks/renderers/execute.tsx`) | The command in the header and body, the card title, the live output preview, the result output and the failure text. |
| Other desktop tool cards (`ToolCallBlocks.tsx`) | Text fields in the tool title, input, output, error and raw display payload, including generic parameters and result blocks. Each card has its own confirmed reveal. |
| Desktop command groups and explore rows | The latest command shown for a group (`execute-group.tsx`, `explore.tsx`); the group has no reveal, the expanded card does. |
| Desktop replay player (`replay/SessionReplayView.tsx`) | Every visible history string: user and assistant text, attachment names, tool headings and command subjects, tool inputs/outputs/errors, diff file paths/lines, and subagent titles/summaries, for live replays and replay files. (Exported replay files are already redacted, `specs/session-replay.md`.) |
| CLI TUI (`tui/src/app-tool-transcript.ts`, `app-tool-components.tsx`) | Tool titles, detail lines (commands, URLs, prompts and every other shown input), restored tool output of a resumed task, tool errors, result titles, diff file paths and diff lines. |

Reopening a task in the desktop app and resuming one in the TUI render history through the same
components, so replayed history is masked the same way as a live turn.

**Not masked.** Approval prompts (desktop permission panel, TUI approval panel): the user is the
reviewer there, and hiding part of the command they approve would change what they judge; the
prompt shows exactly what will run. The approval reviewer model keeps its own redaction and its
rule to escalate to the user when in doubt (`specs/approval-reviewer.md`); display masking never
feeds it or the model. The model's own context, tool inputs and outputs, stored transcripts,
exports (which have their own redaction) and the terminal pane are unchanged.

The permission panel is the sole owner of an explicit approval-preview rendering flag when it
reuses the shell-card renderer. That preview shows the original command, title and any supplied
details immediately, without a secret-reveal notice or confirmation. Rendering the preview does
not approve or run the command. Conversation cards omit the flag and remain masked by default;
their reveal state, recordings and stored rows are unchanged. No setting or persisted permission
grant is introduced.

## Reveal

- **Desktop.** The card title, input, output and failure text all contribute to
  the reveal notice. The replay notice counts every visible step string. Identical text repeated on more than one surface is counted once. The title is
  masked both in the visible summary row and its tooltip. A card or replay that masked anything shows "N secrets hidden" and **Show**. Show
  asks first: "Show hidden secrets?" / "The secrets masked in this command and its output will be
  shown in clear. Anyone who can see your screen can read them." with **Show secrets** and Cancel.
  Confirming reveals that card (or that replay dialog) only, until it is closed or **Hide** is
  pressed; nothing is remembered and other cards stay masked.
- **Hide and asynchronous rendering.** Every DOM commit after Hide uses the masked display
  projection, including code and diff syntax tokens. A renderer must not reuse tokens from the
  previously revealed input while an effect clears or replaces its highlighting state. Tokens
  are eligible only for their exact current code, language, path and theme; otherwise render the
  current projection as plain text until its own highlighting is ready. The same rule applies to
  changed content, remount and late asynchronous highlight results. Raw stored/executed/model and
  approval data are unchanged.
- **TUI.** `/secrets show` explains that secrets will be shown in this terminal and its scrollback
  and asks to confirm by typing `/secrets show` again within 30 seconds; the second one reveals the
  transcript of this TUI session. `/secrets hide` masks it again. The choice is not saved; a new
  TUI starts masked. `/secrets` alone prints the current state and the two commands.
- **Complete TUI reveal warning.** The existing secret-display command owner supplies the complete
  terminal and scrollback warning, the exact second `/secrets show` command and its 30-second
  deadline. The main action area above the composer presents that warning with word wrapping,
  including a narrow terminal or hidden sidebar, and keeps it visible while the confirmation
  command is typed. A shortened sidebar status is not the confirmation notice. Hide cancels the
  notice without revealing; confirmation uses the existing display-only state and does not
  submit a model prompt or change recorded tool rows. No second notice state is persisted.

## Verification

- `tests/secret-display-mask.test.ts` checks the real detector against assignments, token shapes,
  URL passwords and private keys, explicit equals-form values beginning with `-`, quoted
  equivalents, missing-value next flags and other non-secrets, revealing without changing source
  text, and the TUI confirmation/hide flow. React static rendering checks the Bash card's title
  and output are masked by default, including title-only masking with a reveal button.
- `packages/ui/test/liveToolSecretMask.test.tsx` checks generic live desktop tool fields are masked
  in a separate display projection while the original row remains unchanged, including numeric
  sensitive fields, matching title text, duplicate counting and ordinary primitive controls;
  `packages/ui/test/sessionReplaySecretMask.test.tsx` checks replay headings, input, output and diff
  paths/lines.
- `packages/ui/test/permissionSecretDisplay.test.tsx` renders the actual permission panel beside
  the ordinary tool card. It checks the exact unmasked approval command, unchanged approval
  options and source request, no automatic response, and independent masking in the tool card.
- `apps/orvlet-cli/packages/tui/test/secret-display-render.test.tsx` checks the resumed TUI tool
  title, result title, diff path, output and error render through the same display redactor.
- `packages/ui/test/secretDisplayInteraction.row1396.test.tsx` mounts the production live tool
  cards, replay view and confirmation dialog. It checks Cancel, confirmation, per-card isolation,
  Hide and remount reset while preserving source rows. Replay checks include failed tool errors
  and diff lines. JSDOM scrolling is stubbed because it has no layout; disclosure uses the real
  confirmation store and components. It also observes the first committed production lightweight
  diff DOM before passive effects on revealed-to-masked, same-length content replacement and empty
  input transitions, so a later correct render cannot hide a transient stale-token exposure.
- `apps/orvlet-cli/packages/tui/test/secret-display-interaction.row1396.test.tsx` drives the
  production command handler and renders a restored transcript through the production component.
  It checks confirmation expiry, double confirmation, Hide and fresh-session reset, including
  errors and diff lines without changing source data. This is not a real terminal session.
- `tests/secret-display-tui-pty.row1396.test.ts` (opt-in `ORVLET_TEST_TUI_PTY=1`, needs the built
  CLI bundle and TUI package) runs the production TUI in a real pseudo-terminal with an isolated
  HOME and a scripted loopback model, and reads the drawn screen through a headless terminal
  emulator. It checks a masked command, a failing command whose secret goes to stderr, a file write
  whose approval panel shows the exact input, the complete wrapped first warning with no model
  prompt, a refused confirmation after a real 31-second wait, reveal on a timely second command,
  Hide, and a fresh process that asks again. It found that a secret-named assignment at the start
  of a quoted argument (`echo "password=…"`) was drawn in clear; the shell-assignment rule now
  accepts an opening quote as a boundary.
- Real Electron confirmation and grouped-tool interaction, and actual terminal restoration still
  require operator coverage. Mounted DOM and command-handler tests do not establish those gates.

## Recorded browser verification actions and secret presentation

A tool row remains the sole source of recorded browser verification evidence. Before display-only
secret projection, the existing canonical evidence reader validates and freezes its action receipts.
The renderer carries those receipts separately from the masked node; it never sends a masked
capability or masked scope field to Main. Presentation continues to use only the selected masked
or explicitly revealed display projection. Show/Hide changes presentation, not action identity.

Each visible check is paired by verification ID with its source-validated action receipt. A missing
pair disables Reveal. The card uses the action receipt only for ownership matching, capability
availability and the existing native request; labels, URL, message and recorded details remain the
display receipt. Main's current window, task, workspace, turn, generation, document and signed
receipt checks remain authoritative. No persistence, approval, permission, navigation, broadcast
or native routing changes are introduced. Capability values are never rendered as card text.
