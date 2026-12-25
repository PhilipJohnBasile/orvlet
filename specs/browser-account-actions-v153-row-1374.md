# Browser account actions stay with the user

Status: implemented for every browser backend: the in-app browser and both "Your Chrome" transports
(CDP and the Orvlet extension), which share one page-command executor in Main, and the CLI's
headless browser (`--browser-use=headless`, the managed CDP adapter; see "The CLI's headless
browser"). Every backend uses the same classifier and the same one-use challenge rules.

## Goal

Sensitive account steps in a web page, such as typing a password, submitting a sign-in or
password-change form, entering a one-time verification code or card details, stay with the user
regardless of the task's permission mode, project rules, per-site browser grants, hooks and the
approval reviewer. The agent may prepare everything else; that one step happens only after the user
approves it, once, in the task that asked.

## Why at the execution boundary

Browser Use runs each step as a `mcp__node_repl__js` cell; the cell's approval covers the whole cell
and is decided before the page effect is known. Full access, "Always allow in this project", a site
grant or the reviewer can allow the cell. Guessing account changes from the JavaScript text would be
bypassable, so the decision is made where each structured `BrowserCommand` is about to act on the
live page.

## Classification (before any effect)

One classifier serves every backend: `packages/shared/src/browser-use/account-action-classifier.ts`
(`@orvlet/shared/browser-account-action-classifier`: which commands can be account steps, and the
page script that tells) and `packages/shared/src/browser-use/account-action-gate.ts`
(`@orvlet/shared/browser-account-action-gate`: the decision and the one-use challenge store).
In Main, `packages/desktop/src/main/browserView/browserAccountActionGate.ts` checks every command
that can change a page before it runs, in `executeBrowserCommandOnView` (the executor of the in-app
browser and of both "Your Chrome" transports) and before the recording actions that type or click.
The CLI's headless backend checks at the same point of its own executor (see "The CLI's headless
browser"). The rules are the same everywhere:

- **Sensitive fields:** an `input` or `textarea` whose `type` is `password`, or whose `autocomplete`
  names `current-password`, `new-password` (kind "password field"), `one-time-code` ("verification
  code field"), `cc-number` or `cc-csc` ("payment card field").
- **Text entry into a sensitive field:** `type` and `press` (on the field named by `ref`, else the
  focused element), `cuaKeypress` (focused element), `fill`, and Playwright locator `fill`, `press`.
- **Submitting or changing an account form:** a pointer action (`click`, `check`, `select`, `drag`
  target, locator `click`, `dblclick`, `setChecked`, `selectOption`) on a button, link, checkbox,
  radio or select inside a form that contains a sensitive field, or Enter pressed while focus is in
  such a form. Without a form element, a button-like target on a page that shows a sensitive field
  counts as a submit. Clicking into a text field only focuses it and is not held.
- **Page scripts on an account page:** `evaluate` and Playwright `evaluate` (page or locator) on a
  document that contains a sensitive field (visible or not), because a script can fill or submit it.
- The page script that collects these facts reads only tag names, attributes (`type`,
  `autocomplete`, `name`, `id`, `aria-label`, `placeholder`), the associated form and label text. It
  never reads a field's value, cookies, stored passwords or request bodies. Labels come from the
  page and are untrusted: they are shown to the user (cut to 60 characters) but decide nothing.

## The hold (one command, one challenge)

1. A sensitive command is not executed. Main returns `ok: false` with error code
   `account_action_requires_user` and an `accountAction` challenge `{ challengeId, kind, origin,
   target }` (`packages/shared/src/browser-use/account-action.ts`). Main keeps the pending challenge in
   memory (at most 64, 10 minutes): the session, browser id and generation, tab, page URL (without
   its fragment), a per-document id, a digest of the exact command and a fingerprint of the target
   facts.
2. The agent's trusted Node REPL browser broker (`node-repl-browser-broker.ts`, in the agent process)
   receives it. It asks the user through the approver registered for the task's running `js` call
   (`BrowserSiteActivity.accountActionApprover`): an ordinary approval in that task, tool
   `BrowserAccountAction`, rule `browser.accountAction`, risk `high`, options policy
   `account-action`, input `{ accountAction: { kind, origin, target, step } }`. The options are
   **Allow once** and **Deny** only: no project or task rule, no site grant, no Full access. Values
   typed into the field are never part of the request.
3. **Allow:** the broker sends the same command again with `accountActionApproval: { challengeId }`
   in the request envelope (protocol `interaction/browserExecute` → Local Host → Main), outside the
   command, so a JavaScript cell cannot set it. Main looks the challenge up, removes it (one use,
   whatever the outcome), and runs the command only when the session, browser, generation, tab, URL,
   document id, command digest and target fingerprint all still match; otherwise it returns
   `account_action_stale` ("The page changed after you approved this account step, so it was not
   done.") and nothing runs.
4. **Deny, timeout, cancel:** the broker throws in the cell: "You kept this account step (<kind> on
   <origin>) for yourself, so it was not done. Ask the user to do it." Nothing runs; the challenge
   expires unused.

Who cannot answer: the approval reviewer (hard limit `account_change`, "account step in a web page"),
permission hooks and project rules (the request goes straight to the broker, like the command sandbox
escalation), Full access and Yolo (the step's own approval is separate from the cell's), per-site
browser grants, remote control and chat channels (`high` risk needs the Mac). Project deny rules for
the browser tool still deny the cell before it runs.

When no `js` call of the task is running (the challenge arrives for a session without a registered
approver) the step is refused: "This account step needs your approval, but the step that asked has
ended." Internal paths that cannot ask (recordings) refuse sensitive actions:
"Recordings cannot act on password, verification code or card fields."

## The CLI's headless browser

`orvlet --browser-use=headless` (no desktop app) gives the agent a managed headless Chromium through
`ManagedCdpBrowserControlPort` (`apps/orvlet-cli/packages/adapters/src/browser/index.ts`). Its
page commands are checked by `apps/orvlet-cli/packages/adapters/src/browser/account-action.ts`
after the tab is resolved and before `executeManagedPageCommand` acts, with the same target specs,
page script, kinds, labels, decision and messages as Main:

- **Targets:** a `ref` is the element handle the managed snapshot kept for it (the classifier runs
  on that element; a ref that is no longer attached is unresolved and the command fails as stale
  without acting). A point, the focused element and the whole document are classified by the page
  script in the main frame (`Runtime.evaluate`, which also runs on pages whose Content Security
  Policy forbids `eval`). A Playwright locator with exactly one match is classified on that element,
  in its own frame; with no match or several, the page as a whole is judged and a page with a
  sensitive field holds the step as an account form step ("act on"), never less strict than Main.
- **Document identity:** the main frame's loader id from `Page.getFrameTree` (changes with every
  navigation, cannot be set by page script); the page-provided id is only a fallback.
- **Scope:** the challenge is bound to the task's session id, the backend's browser id and
  generation, and the tab id. A browser restart (a new generation) or another task cannot use it.
- **Owner:** each `ManagedCdpBrowserControlPort` owns one in-memory challenge store (the CLI process
  that launched the browser); closing the CLI drops it (fail closed). The agent's broker resubmits
  with `accountActionApproval` on `BrowserControlExecuteInput` in the same process: there is no Local
  Host hop, and a cell still cannot set it.
- **Who answers:** the same approver as on the desktop (the task's running `js` call, Allow once or
  Deny). In the terminal UI that is the approval prompt. Non-interactive runs (`orvlet exec`, `-p`)
  use the deny broker, so a held step is refused and handed back to the user.

## Ownership

- Main (and, for the CLI's headless browser, the managed adapter of the CLI process) owns
  classification, the pending challenges and execution; neither owns task or approval state.
- The agent runtime owns the approval (its permission broker, the same path as every approval) and
  the one resubmission. The Local Host only relays the envelope field.
- No second approval store, no persistence: a restart drops pending challenges (fail closed).

## Limits

- Cross-origin iframes (for example an embedded sign-in widget from another site) are not inspected:
  a step whose target is inside such a frame is classified by the outer page only.
- Pages can hide what a field is (for example a custom widget without `type="password"` or
  `autocomplete`); classification is a strong signal, not universal protection.
- A single click that triggers account changes through page script without a form or sensitive field
  is not recognized.

## Verification

- `tests/browser-account-action-gate.test.ts`: Main's check with the shared classifier page script in
  a DOM (password, new-password, one-time code and card fields; form submit by click and Enter; SPA
  button without a form; evaluate on an account page; ordinary fields and pages pass), the shared
  gate's challenge issue, one-use consumption, expiry, and refusal on a changed URL, document,
  command, target, session, browser generation or tab.
- `apps/orvlet-cli/packages/adapters/test/managed-browser-account-action-row1374.test.ts`: the CLI's
  headless backend in a real headless Chrome or Chromium (skipped, and reported as skipped, when the
  machine has none), against a loopback page server: password, verification code and card fields;
  submit by ref click, point click, Enter on a ref and on the focused field; a locator fill and click
  on a password change page; several locator matches judged by the page; a button without a form;
  page scripts held on an account page and run elsewhere; a page whose Content Security Policy
  forbids scripts; ordinary steps run; an approval runs the step once (what reached the server is
  the evidence), and is refused after a reload, from another task and in another tab.
- `apps/orvlet-cli/packages/bootstrap/test/browser-account-action-broker.test.ts`: the broker asks the
  registered approver and resubmits once with the challenge id on allow, refuses on deny, refuses
  without an approver, refuses a second hold, passes other failures through, never accepts a
  challenge id from the cell, and the approval request carries no typed value; the prompt offers
  Allow once and Deny only. The same broker against the CLI's headless backend: a denied password
  change never reaches the server and Allow once runs exactly the approved steps.
- `apps/orvlet-cli/packages/core/test/browser-account-action-approval.test.ts`: the approver asks the
  permission broker directly (in Full access too) with Allow once and Deny only, counts only an
  explicit allow (not a reviewer approval, a failure or a cancel), is registered only for the
  running `js` call, and the reviewer's hard limits refuse account steps and browser steps; a Bot
  task keeps its account and password guidance and follows the built-in asks and custom allow, ask
  and deny rules.
- `packages/ui/test/browserAccountActionPresentation.test.ts`: the approval panel copy.
- Not yet recorded: an acceptance run in the packaged desktop app (Electron) with a real model.
