# Routines: record and replay browser and computer-use actions

Parity rows 773 (saved browser shortcuts) and 75 (record and replay). A **routine** is the list of
browser and computer-use actions a task performed, saved under a name so a later task can replay
them. Saving also writes a skill, so the routine can be found and run like any other project skill.

## What is recorded

SaveRoutine reads the task's model-visible transcript (`readModelVisibleMessages`): private `!!`
shell turns (specs/composer-context-references.md, "Private shell messages") are never recorded.

`SaveRoutine` reads the current task's transcript (`SessionStorePort.messages`) and collects, in
order, every **completed, successful** call of a replayable tool:

- Browser Use: `mcp__node_repl__js` and `js` (the node_repl cell, with its `code` and `title`).
- Computer Use action tools: `computer_use_open_app`, `…_click`, `…_type_text`, `…_press_key`,
  `…_scroll`, `…_drag`, `…_wait`, `…_move_to_display`, `…_set_full_screen`,
  `…_select_menu_item`, `…_batch` and `…_clipboard_write`.

Reads are not recorded (`get_app_state`, screenshots, zoom, list tools, `clipboard_read`): they
return data of the recording task, not actions to repeat. Failed, denied and cancelled calls are
not recorded, nor are calls of a subagent. Only the tool name and its input are stored; tool
results, screenshots and page contents never are. At most 100 steps; a task with none fails with
"This task has no browser or computer-use actions to save.". `steps` (optional, 1-based indexes of
the collected list) keeps only those steps.

### Typed text is not saved unless the user keeps it

Detecting password fields from a transcript is not reliable (focus moves with Tab, clicks by
coordinates, apps named by bundle id, selectors like `#pwd`), so saving is **fail-safe**: no typed
value is saved by default.

- **What counts as typed.** The `text` of `computer_use_type_text`, of a `type_text` action of a
  `computer_use_batch` and of `computer_use_clipboard_write`; a `computer_use_press_key` (or batch
  `press_key`) whose key produces a character (one character, alone or with Shift, such as `a`,
  `7` or `shift+x`; named keys such as Enter, Tab, Escape, arrows, Backspace, Delete, Home, End,
  PageUp, PageDown, F1–F24 and Control/Meta/Alt shortcuts are not typing).
- **Browser cells: safe literals are kept, everything else is withheld** (the owner's choice,
  2026-09-30). A value can reach a page in too many ways (`el['value'] =`, `Object.assign(el, {
  value })`, `setRangeText`, `textContent` of an editable element, the clipboard and a paste,
  `press` in a loop, a variable set in one cell and used in the next, character codes, a PIN pad
  clicked key by key), so the recorder does not look for typing. It parses the cell with the
  TypeScript compiler's parser (`routine-literals.ts`), imported through
  `@orvlet/dynamic-workflow/typescript` so the CLI bundles the one copy the workflow analysis
  already uses, and classifies every literal by its real syntactic parent: the call and argument
  position, an assignment, a `+` expression, a template. A chain of string literals joined with
  `+` is folded into one value and judged as one. **The whole cell is withheld when** the parser
  reports any syntax problem; the cell is larger than 256 KB or nests brackets, parentheses or
  braces more than 200 deep (checked before parsing); classification fails for any reason (such
  as a stack overflow on a very long `+` or `&&` chain); or the tree holds a node that carries text
  the recorder does not classify (JSX text, for example). The saved code is built in one pass from
  the sorted edits (comment ranges merged), so time grows linearly with the cell. Names the cell
  declares itself (a local `sleep`, `setTimeout` or `goto`, including properties set with
  `obj['name'] =` or `Object.defineProperty(obj, 'name', …)`) are not the real APIs. Only these
  literals are kept:
  - **Navigation URLs**: the first argument of a `goto`, `navigate`, `newPage`, `newTab`,
    `openTab` or `waitForURL` method call, or of `open`/`window.open`, when it is an `http(s)` URL or
    a path starting with a single `/` that stays on the same site (`sanitizeNavigationUrl`). User
    name and password are removed. `[redacted]` replaces:
    - the value of every query or fragment parameter whose key is secret: the download-history list
      (`isSecretQueryParameter`), or a key any of whose words (split at camelCase, `_`, `-`, `[`,
      `]` and digits, so `userPin`, `pinNumber`, `otpCode`, `pw1`, `data[pin]`) is a credential
      word: `pass`, `passwd`, `password`, `passcode`, `pwd`, `pw`, `p`, `pin`, `pincode`, `otp`,
      `code`, `cvv`, `cvc`, `csc`, `ssn`, `secret`, `token`, `auth`, `key`, `credential`,
      `verify`, `verification`, `login`, `signin`, `bearer`, `cookie`, `seed`, `mnemonic`,
      `answer`, `phrase`, `private`, `unlock`, `state`, `nonce`, `saml`, `samlresponse`; a key with non-ASCII letters (look-alike
      characters) counts as secret too. Parameters may be separated by `&` or `;`; keys are checked
      after percent-decoding with control and format characters (NUL, zero-width space) removed;
    - a value (or a bare part without `=`, such as `?4821`) that contains four or more consecutive
      digits or four or more digits in groups separated by spaces, `+`, `-`, `.`, `,`, `_` or `/`
      (`12+34+56+78`, `12 34-56`, `12,34`, `12_34`, `12/34`), looks like a card number, a JWT, a high-entropy token or anything the general secret
      check changes, or that holds a nested URL or parameter list with a secret; values are
      decoded (`+` as a space, then percent-decoding) before these checks;
    - `;jsessionid=` and credential-key path parameters, token-shaped path segments (card numbers,
      JWTs, at least 16 characters mixing letters and digits with high entropy; a canonical UUID
      stays), a segment the general secret check changes, a segment that decodes to parameters with
      a secret, the segment after a credential-word segment (`/otp/…`, `/password/…`, `/token/…`,
      `/login/…`, `/reset-pin/…`), and everything after a single-use link segment (`reset`,
      `magic`, `verify`, `verification`, `invite`, `confirm`, `activate`, `unsubscribe`) including
      its query and fragment values. A last segment that looks like a file name (a name with an
      extension) stays unless one of its `-`/`_`/`.`-separated parts is token-shaped, so release
      assets such as `node-v24.14.0-darwin-arm64.tar.gz` are kept;
    - host name labels that are token-shaped, contain a credential word or that the general secret
      check changes (the check runs on the host as written, before the URL parser lowercases it);
      the port is checked the same way (ordinary port numbers stay).
    A fragment that is a route (`#/orders`) stays. A URL with anything redacted makes the step a
    user step (below).
  - **Selectors**: the first argument of a `locator`, `click`, `dblclick`, `hover`, `focus`,
    `tap`, `check`, `uncheck`, `waitForSelector`, `querySelector`, `querySelectorAll`, `$`, `$$`,
    `$eval`, `$$eval`, `getByTestId`, `getByRole`, `getByText`, `getByLabel` or
    `getByPlaceholder` call, when nothing in it could be a value. It is withheld when it contains
    any digit (a PIN pad is clicked by `#key-4`, `[data-key="4"]`, `:nth-child(4)`, `>> nth=4`,
    `getByText('4')` or `getByTestId('digit-4')`; the tags `h1`–`h6` are allowed), a credential
    word, an attribute test on a value or a name (`value`, `data-value`, `aria-valuenow`,
    `aria-valuetext`, `aria-label`, `title`, `placeholder`, `alt`, in any case, with escapes and
    spaces ignored; a plain `[name=…]` names a form field and stays), a role selector with a name
    (`role=…[name=…]`, `internal:role`), a text
    selector (`text=`, `has-text`, `:text(`, `:text-is`, `:text-matches`, `internal:text`,
    `internal:attr`, `internal:label=`, a Playwright quoted text selector `"…"` or `>> "…"`), an
    XPath (`xpath=`, or starting with `/` or `..`), an email address, an `id=`/`data-testid=` value
    or quoted attribute value that looks like a person's name (two or more capitalized words), or
    `getByText`/`getByLabel`/`getByPlaceholder` text longer than 40 characters or that looks like a
    person's name or an email address. A
    selector that is one bare word must be an HTML tag name.
  - **Numbers** only where they are timing values of the real timing APIs: the first argument of
    `page.waitForTimeout(…)`, `frame.waitForTimeout(…)` or `tab.waitForTimeout(…)` (receivers the
    cell does not define itself) and the second argument of the global `setTimeout(fn, ms)` (or
    `window.`/`globalThis.setTimeout`), written as a plain number and with the call's result
    discarded. No number is kept as timing when the cell contains any form that could rebind these
    names: `&&=`, `||=` or `??=`, a destructuring assignment, `Reflect.set`, `Reflect.defineProperty`,
    `Object.assign`, `Object.defineProperties`, `Object.setPrototypeOf`, `Reflect.setPrototypeOf`, or
    a `with` statement. Every other number is withheld: `nth`, `first` and `last` indexes,
    coordinates, numbers passed to `evaluate`, `$eval`, `selectOption`, `setAttribute`,
    `dispatchEvent` or an event constructor, numbers in an options object or array, numbers
    assigned to any property or variable or used in `+=`, signed numbers, BigInts, and numbers
    passed to functions the cell names `sleep`, `delay` or `wait`.
  - **The cell's `title`** (the model's label for the step) is removed from the saved step, like any
    other string; the step is then described by its first line of code. Explicitly keeping a
    permitted browser literal never keeps this model-written label.
  Every other literal is withheld as a placeholder: strings, templates and regular expressions
  become `"[withheld]"` and numbers `0`. That covers every value typed or set into a page and
  anything the recorder cannot classify. Comments (including a `#!` line) are removed. An
  identifier that looks like a token (a high-entropy name or one the general secret check
  changes) withholds the whole cell; other identifiers are code, not values, and are kept. A cell
  whose literals were all kept and nothing redacted is replayed as saved; a cell with a withheld
  literal or a redacted URL part is saved with that code, marked `needsUserInput: true` with the
  reason "browser code with values", and is not replayed unless the user keeps the cell (which
  keeps the original code, with the keep guards below). The approval lists, per browser step,
  which literals were kept (with their value, such as `'#submit'` passed to `click()` or the
  redacted URL) and which were withheld (by kind only, such as "a string passed to fill()", never
  the value).
- **Default.** Every typed Computer Use value is removed (the text or key) and the step is marked
  `needsUserInput: true` with the reason ("typed text", "a typed key"). The rest of the step (app,
  tool) stays so the replay can say what the user must do.
- **Keeping a value.** `SaveRoutine { keep_values: [n, …] }` asks to keep the value of those steps
  (numbered like `steps`: the recorded step numbers, which equal the saved step numbers when
  `steps` is not given). A value is kept only when all of these hold; otherwise the step stays
  withheld and the result says why:
  - it does not look like a secret (privacy filter spans and the shared token shapes find nothing);
  - for Computer Use, a `computer_use_get_app_state` of that app (matched by the name used in that
    call or the name or bundle id in its `App:` line) was recorded **after the last Computer Use
    action** (any click, key, typing, menu, drag, scroll, batch or app switch, in any app, moves
    focus, so an older state proves nothing), and it shows **no** `SecureTextField` at all; in a
    batch, no action before the typed one may move focus; with no such state the keep is refused;
  - for the browser, neither this cell nor the browser cell before or after it mentions a
    credential word (`pass`, `passwd`, `password`, `passcode`, `pwd`, `pw`, `secret`, `token`,
    `otp`, `one-time`, `2fa`, `mfa`, `pin`, `credential`, `api key`, `auth`, `login`, `signin`),
    matched anywhere in identifiers too (`#user_password`, `userPwd`).
- **Every other string** of a saved step is checked for secret shapes as well; a match is replaced
  by `[redacted]` and the step is marked `needsUserInput`.
- **The approval shows exactly what will be written.** SaveRoutine resolves its input before the
  approval. The approval input carries `overwrites` (a routine of that name exists and will be
  replaced) and `step_details`: for every step to save, `{ number, recorded_step?, tool, fields,
  status, reason? }`, where `fields` is every input field in full (the complete code, all typed
  text), `status` is `saved` (replayed as recorded), `kept` (a typed value kept at the user's
  request; it is written to the project file), `withheld` (saved without its value) or `refused`
  (the user asked to keep it and the keep was refused), and `reason` says why. The permission
  panel has a dedicated presentation for SaveRoutine and RunRoutine (`permissionRoutine.ts`) that
  lists every step with its number and all its fields, marks kept values as "saved to a project
  file", shows each withheld and refused step with its reason, and says when an existing routine
  will be overwritten. The handler writes those resolved steps, not a new reading of the transcript.
  SaveRoutine asks **every time**, in every mode, and cannot be always-allowed, so a kept value is
  always seen by the user before it is written.
- **Numbering.** Everywhere (the approval, the result, the skill, RunRoutine's messages and
  `from_step`) "step N" is the step's position in the saved routine. When `steps` picked a subset,
  the approval and the result also give the recorded step number ("step 2, recorded step 5").
- **The result says what happened**: which steps were saved without their value, which values were
  kept, which keeps were refused and why, and that routines are project files that may be
  committed to the repository and shared. It never claims that secrets were detected.
- `RunRoutine` never replays a step marked `needsUserInput`: it stops before it, says which step
  the user must do and what it was ("step 3: typed text in Safari"), and the model continues after
  the user with `RunRoutine { name, from_step: 4 }`. Its approval uses the same presentation: every
  step from `from_step` on with its number and full fields, and each step that needs the user. The
  saved file never contains a withheld value.

## Where routines live

- `<workspace>/.orvlet/routines/<name>.json`: `{ version: 1, name, description, createdAt,
  steps: [{ tool, input }] }`. `name` is 1–64 characters of `[a-z0-9-]` (the model's name is
  lower-cased and other characters become `-`).
- `<workspace>/.orvlet/skills/<name>/SKILL.md`: frontmatter `name` and `description` (the
  description is one line, JSON-quoted), and a body that says to run the routine with
  `RunRoutine` (`name: <name>`). Every recorded or model-provided field (the description, step
  titles, apps, menu paths, typed text) appears only inside one fenced block labeled as recorded
  data, not instructions: newlines, other line and paragraph separators (U+0085 NEL, U+2028,
  U+2029) and control characters inside a field are replaced by spaces, the fence is longer
  than any backtick run in the data, and nothing recorded can start a heading, a list item or a
  new instruction outside the fence. It is an ordinary project skill (`specs/document-skills.md`
  naming rules), so it appears in the skill list and can be invoked as `/<name>`.
- Both are project files. A routine is data, not code: the steps are ordinary tool inputs that are
  checked and approved again when replayed.

## Tools

| Tool | Purpose | Approval |
| --- | --- | --- |
| `SaveRoutine` | Save this task's browser and computer-use actions as a routine and skill | asks **every time**, in every mode, and cannot be always-allowed (writes two project files that may be committed); the prompt shows every step to save in full, including each kept value; plan mode denies |
| `RunRoutine` | Replay a saved routine | asks **every time**, in every mode, and cannot be always-allowed; the prompt shows every step in full: the complete code of each browser cell and all typed text |

### Replay

- `RunRoutine { name, from_step? }` loads `.orvlet/routines/<name>.json` and validates it (version 1, 1–100
  steps, each a replayable tool name with an object input). The loaded steps replace anything the
  caller passed, and the approval input carries `step_details`: for each step its tool and its
  complete input (the full code of a browser cell, every typed text, key, menu path and
  coordinates), so the user approves exactly what will run. `from_step` (1-based, default 1)
  starts the replay at that step, after the user did a step that needs them.
- Each step is an ordinary tool call through the session's executor
  (`context.nestedToolCalls`, selection `routine`), with call id `<RunRoutine call id>:<n>`.
  Only replayable tools that are **offered in the current step** can run: with Browser Use or
  Computer Use turned off, their steps fail with "not available in this task" and the replay
  stops. The offered-tool gate, input validation, hooks, the permission service and its prompts
  apply exactly as for a model call, so every step is approved again under the current task's
  mode and rules: the recording carries no approval, no site grant and no Computer Use app
  permission. (A standing project rule the user created, for example **Always allow** for an app,
  applies as it would to a direct call.)
- Steps run one at a time, in order. The replay stops at the first failed, denied or cancelled
  step and reports `n of N steps done`, the failed step and its error. Stop cancels the current
  step and ends the replay.
- The result lists each step (`1. Browser: <title or first line of code> — done`, `2. Computer
  Use: click in Safari — denied`) and the text each browser step returned (at most 2 000
  characters per step, 20 000 in total).

## Where the tools are offered

Main sessions with Full prompt size (Compact and Minimal keep their short tool lists). In a
subagent both tools refuse to run. `SaveRoutine` is refused in plan mode (it writes files);
`RunRoutine` asks every time in every mode, including Full access, and its steps follow the mode.

## Verification

`apps/orvlet-cli/packages/core/test/routines.test.ts`: collecting steps from a transcript (only
successful replayable calls, reads and failures skipped, order kept, `steps` selection, cap), the
files written (routine JSON and SKILL.md with valid frontmatter), name normalization, loading and
validation errors, the approval metadata (SaveRoutine asks, RunRoutine always asks and has no
always-allow), and a replay through a real `ToolExecutorImpl` with a recording browser tool and a
recording Computer Use tool: every step asks through the permission broker again, a denied step
stops the replay, a tool that is not offered fails the step, and the order and inputs match the
recording. These executor fixtures use the real filesystem port and a canonical disposable
workspace for ordinary private-path admission; recording handlers do not replace that guard.
Recorded browser steps bind their browser and tab through the existing public browser API in
the same cell. An undeclared ambient tab is not accepted as proven browser-only code. Those
selection identifiers remain ordinary withheld literals unless the fixture user explicitly keeps
them; navigation URLs alone retain their existing automatic-safe rule. The recorded label stays
absent even after an explicit keep, and the skill summary uses the existing 120-character code cap.
Also, eight password flows, each saved without the value and each refused when kept: a click on
a secure field by element index, Tab into the password field, a click by coordinates, the app named
by bundle id, browser code filling `#user_password`, filling `#pwd`, setting `.value = '…'` on a
password input, and `click('#pw')` followed by `keyboard.type` in a separate cell; the browser
probes `el['value'] =`, `Object.assign(el, { value })`, clipboard `writeText` then a paste,
`setRangeText`, an editable element's `textContent`, `press` in a loop, a value set in one cell and
used in the next, and `String.fromCharCode` all save no value by default;
`goto('https://example.com/a?token=x')` is saved as `https://example.com/a?token=[redacted]`,
`waitForTimeout(500)` and `click('#submit')` are saved as written, and `fill('#pw', 'x')`,
`el.value = 'x'` and `fill('#email', someVar)` after a cell that set `someVar` from a literal are
withheld; the approval shows each kept and withheld literal; the final review probes save no
value: numbers passed to `evaluate`, in options objects, assigned with `valueAsNumber =`, `+=`,
`dataset`, `setAttribute`, `InputEvent` data, `selectOption` or a variable; token shapes in a URL
path, query or fragment; credential-word keys (`p`, `pw`, `pin`, `passcode`, `pincode`,
`auth_code`, `verification`); card numbers, high-entropy segments and single-use links (a UUID
record id stays); value-carrying selectors; the step title; and an ambiguous `/` withholds the cell;
every probe of the parser review (`routines-probes.test.ts`: about 260 cells covering regular
expressions after `instanceof`/`default`/`extends`/`...`, comments and regular expressions inside
`${}`, concatenation, PIN pads, `+` in query values, host labels and ports, camelCase keys,
credential path segments, text and XPath selectors, and local `sleep`/`delay`/`wait`) saves no
value, except the few documented there as ordinary data (such as `?q=hunter2` or a port number); a keep with an app state
older than the last click is refused; the permission panel renders every step, each kept value
marked as saved to a project file, each withheld and refused step, and the overwrite notice; a kept
non-secret value in a window without a password field is saved and replayed; `from_step` resumes;
browser replay controls use a bound tab and its supported `reload()` operation. A model-written
title is absent even when browser values are explicitly kept; recorded descriptions remain inside
the data fence of SKILL.md. The approval input carries the full code and typed text.
