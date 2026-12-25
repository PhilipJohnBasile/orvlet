# Browser credential fill (row 1376)

## Scope

This is a user-mediated credential request for the built-in Orvlet browser. The agent asks to fill
one password field. Orvlet shows a secure input for that request; the user can select and copy the
saved password in macOS Passwords and paste it into that input, or, since 2026-10-18, choose a
password saved in the login keychain for exactly that origin (see "Saved passwords"). Orvlet does
not enumerate the keychain across sites, import its records, or create a second password vault.
Other browser backends do not gain this capability through this contract.

The password is sent to the approved website by design. The model must never receive the value in
tool input, tool output, a prompt, page inspection result, diagnostic, log, or persisted session
record. The page and its scripts necessarily receive the value so the site can authenticate the
user; Orvlet does not promise to protect a credential from the website that the user explicitly
approved.

## Owners and request order

- The window's Local Host remains the owner of task admission, session identity and permission
  mode.
- Main's browser guest manager owns the live browser guest, pending fill request and the
  secret-free observation guard. Main derives the active top-level origin and verifies the live
  tab/document. It never accepts an origin or tab owner from the page or an untrusted payload.
- The renderer owns the short-lived secure-input value until the user submits the request. It sends
  that value directly to Main through a dedicated platform IPC route, never through the Host or
  BrowserControlPort. The active page receives the value; no credential copy is persisted.
- A model-facing request carries a selector and the existing browser context only; it has no
  username/password value, clipboard value, or password-store record ID.

Event order:

1. The agent's zero-secret browser request enters `mcp__node_repl__js` admission for the owning
   session and turn.
2. Main resolves one live top-level `input[type=password]`, derives its HTTPS origin and a safe
   field label, then opens a request in the renderer for the Browser pane that owns that tab.
   Cross-origin frames, insecure pages, hidden fields, disabled/read-only fields, and ambiguous
   selectors fail closed.
3. The renderer displays the exact origin and field label, a masked input, and **Fill once** and
   **Cancel** buttons. The user may switch to Passwords, copy the saved value and paste it into the
   masked input before choosing **Fill once**. This human input is required in every permission
   mode; Full access and per-site grants cannot answer the request. A cancel, renderer close, or
   short timeout clears the input and returns a generic result.
4. On **Fill once**, the renderer sends the value over a dedicated IPC route directly to Main.
   Main revalidates the pending request ID, sender window, session, workspace identity/path, remote
   session, browser ID/generation, tab, document, origin, target field and expiry. Any navigation,
   tab close, owner/lease change or mismatch rejects the request and clears the UI input.
5. Main activates the observation guard before invoking the page, then fills the exact field
   through a CDP function call whose credential is a protocol argument, not source text or a
   BrowserCommand. Main sends no credential to the Host, logs, events, tool result or diagnostics.
   Both renderer and Main release their transient references after the operation. The request is
   consumed once and cannot be replayed.
6. The Host receives only a generic success or failure. No field value, clipboard text, input
   length, page-supplied error text, or credential-bearing exception is returned to the model.

## Page observation guard

After fill, Main holds an observation guard on the filled tab (covering every tab of its storage
profile, see "Agent script and shared storage") until a human presses **Resume browser access**
in Orvlet. It holds across redirects and document changes so an authentication response cannot
echo the submitted password into a page result before the guard is released. The human Resume
control displays the live HTTPS origin and binds its click to the same owning tab/session; it is
not exposed as a Browser Use method or a model-callable capability. The guard contains only
browser/session bindings and state; it contains no credential bytes. Closing the tab or its owning
Host destroys the guard. Reassigning a live tab to a different owner does not transfer the guard
or grant that owner access to the page.

While the guard is active, agent-facing page observation is refused with one generic message:
page and locator `evaluate`, DOM/ARIA snapshots, text and attribute reads, element information,
screenshots, console messages, and network response bodies. The agent may issue only non-returning
browser interactions already admitted by the normal runtime permission path (for example clicking
a submit button identified before the fill) and bounded navigation waits that return no page
content. The human-only Resume control releases the guard after the user has inspected the
sign-in outcome.

This closed observation window is deliberate: leaving generic `page.evaluate()` available would
allow `document.querySelector('input[type=password]').value` to return the credential directly to
the model. Masking screenshots or filtering a direct fill result would not close that path. The
guard must be enforced in Main before every result-bearing Browser Use command, including generic
page and locator evaluation; it must not rely on prompt wording or a model-side filter.

The prompt itself is also exposed to Orvlet's app-level computer-use accessibility path, which is
separate from Browser Use. Current macOS code suppresses printable-key observations when the
focused element reports `AXSecureTextField` or `AXPasswordField`, but its value sanitizer redacts
only `AXSecureTextField` roles/subroles. Therefore Electron's actual AX role for the prompt must be
verified, and both secure role spellings must be redacted before claiming the UI input is
model-blind. Screenshot output is expected to show only masked glyphs, but that also needs a real
Electron check. The prompt must not be shown as safe based only on HTML `type="password"`.

## Agent script and shared storage (2026-10-11)

A verifier's adversarial run in the real app showed that the per-tab pause alone did not keep the
value from the model. Before asking for the fill, the agent's own `evaluate` added an `input`
listener to the password field that copied the value into `localStorage` and `window.name`. The
agent then read the copy from a second tab on the same origin while the first tab was paused, and
from the filled tab after Resume. The site itself is trusted with the value; the agent is not, so
two rules close this:

- **No fill where agent script ran.** Main records, before dispatch and in the same synchronous step
  as the pause check, every origin where agent-supplied script runs in a tab: page `evaluate`,
  `playwright.evaluate`, and a locator `evaluate` or expression. A frame locator records an unknown
  origin. The record lasts for the tab's life, across navigations, because a document kept in the
  back/forward cache or a window opened from it keeps the planted code alive. A credential fill on
  origin O is refused while any live tab of the same storage profile has run agent script on O or
  in a frame of unknown origin. The refusal is checked when the request is made and again on
  **Fill once**, after the last await and immediately before the pause starts, so script that ran
  while the prompt was open (a parallel evaluate, another tab) also refuses it. The agent recovers
  by closing those tabs and opening the sign-in page in a new tab without running page scripts.
  Orvlet's own page helpers (snapshots, element info, waits, the fill resolver) are not agent
  script. Script on another origin, or in another storage profile, does not refuse the fill.
- **The pause covers the storage profile.** Tabs that share an Electron session share the site's
  storage and can reach each other's windows. While a fill's pause is active, every tab of the
  filled tab's storage profile is paused, including tabs opened during the pause; a tab whose
  profile is unknown is treated as paused. Their summaries show only their own origin. Tabs of
  another storage profile are not paused. Resume releases them all.

What the site stores about the value is the site's business, as the Scope section says. The rules
above ensure that agent code was not present to copy it.

## Failure and lifecycle

- An invalid target, insecure origin, stale request, disconnection, timeout, rejected paste,
  renderer close or cancelled request produces a generic error and never logs or returns clipboard
  or page content.
- The fill request is one-use, exact-origin, exact-document and short-lived. It is revoked on any
  mismatch, navigation before consumption, cancellation, tab close, or owner/session/workspace/
  remote-session/browser-generation change.
- The observation guard belongs to the filled tab and covers every tab of its storage profile. It
  cannot be inherited by a subagent or another workspace, and survives redirects until the human
  releases it. A stale command cannot release or reuse it.
- Nothing is persisted, synchronized, exported, or copied to another browser backend. The user
  keeps the operating system's existing password-manager and browser controls.

## Verification

Focused tests must prove: the model-facing request/result schema has no secret field; both
`AXSecureTextField` and `AXPasswordField` accessibility values are redacted; only a live
HTTPS top-level password input can be targeted; the user-facing request is bound to exact origin
and browser owner/document identity, expires and is consumed once; the renderer sends the value
only over the direct UI-to-Main route; stale navigation and owner changes reject the fill; every
page-data command is blocked while the observation guard is active; only a human UI action can
release that guard; and failures do not contain page or credential text. Real Electron acceptance
must use a disposable profile and a local HTTPS sign-in fixture, inspect the origin and field in
the secure prompt, fill using a copied test password, verify the model sees neither the secret nor
page content before user release, then verify browser access resumes only after the human Resume
action. Unit tests do not establish macOS Passwords AutoFill integration or packaged Electron IPC
acceptance.

## Implementation (2026-10-10)

- **Agent request.** `tab.requestCredentialFill({ selector? })` (Browser Use API, documented in the
  plugin's `safety.md`) sends the zero-secret command `{ method: "requestCredentialFill", selector?,
  tabId? }`. It resolves `{ status: "filled" }` or throws a generic `credential_fill_refused` reason
  written by Main (insecure page, no/ambiguous/lookalike/hidden/disabled field, user cancelled, page
  changed, timed out, recording running). Managed headless CDP and the user's Chrome return
  `capability_unsupported`. The node_repl browser cell check
  (`apps/orvlet-cli/packages/core/src/permission/browser-site-cell.ts`) lists `requestCredentialFill`
  as an allowed member; without it the runtime refuses the whole agent cell as an unprovable path
  before Main is reached. Being allowed by the cell check grants nothing: the call still needs the
  normal node_repl approval, and only the human masked prompt can complete it. The Host bridge allows the command 35 s; Main settles it within the
  30 s request lifetime.
- **Main.** `BrowserCredentialFillController` (`browserView/browserCredentialFill.ts`) owns pending
  requests and the pauses; `BrowserGuestManager` supplies a port that reads the live URL, the
  main-frame `loaderId` (`Page.getFrameTree`) and the owner, and runs the page-side resolver. The
  resolver accepts exactly one visible, enabled, writable `<input>` whose property and attribute
  types are both `password`; a text field named or labelled "password" is refused. The fill is a
  `Runtime.callFunctionOn` on the resolved element with the value as its only argument; the object
  is released afterwards. A main-frame navigation, tab close, owner/session/document/origin change,
  window mismatch, abort or timeout ends a pending request without filling.
- **Reveal.** Once the prompt is open (never for a refused request), Main selects that resident tab
  and sends the owner window the same `human-reveal` visibility event as a verification Reveal, so
  the Browser pane opens on the tab carrying the prompt. The renderer applies it only while that
  task is on screen; otherwise the prompt waits in the task's pane and the request expires after
  30 s.
- **Renderer.** `BrowserCredentialFillBar` in the agent browser pane shows the origin, field label, a
  masked uncontrolled `type="password"` input, **Fill once** and **Cancel**. The value is read from
  the input once and the input is cleared before the dedicated invoke
  (`orvlet:browser-credential-fill-submit`); prompts and pause state arrive on
  `orvlet:browser-credential-fill-prompt` and `orvlet:browser-credential-guard`. All four routes are
  behind the app IPC sender gate (Orvlet's main frame only; never a guest page).
- **Observation pause.** Once the user submits, Main pauses the tab before calling the page. While
  paused, only `click`, `press`, `cuaKeypress`, `hover`, `scroll`, `cuaScroll`, locator
  `click`/`dblclick`/`press` without an expression, `waitForLoadState` and the plain delay
  `waitForTimeout` run, and their results
  keep only the outcome (no value, state, tab data or page text). Everything else, including
  screenshots, DOM/accessibility snapshots, evaluate, text/attribute reads, element info, getState,
  navigation, typing, console/network logs, response bodies, recordings and another credential
  request, returns `browser_access_paused`. Tab summaries and response metadata show only the
  origin. A held sign-in click keeps its row 1374 account-action challenge (so the user can allow
  it) with the page-derived target label removed.
- **Agent script record.** `agentScriptReach(command)` classifies agent script; `BrowserGuestManager`
  keeps `agentScriptOrigins` per tab and answers the port's `agentScriptReachedOrigin(origin)` across
  the live tabs of the same Electron session. The port's `profileKey()` names that session, and
  `BrowserCredentialFillController.pauseFor(tabId, profileKey)` answers for every tab of it.
- **Resume.** The renderer's **Resume browser access** sends `orvlet:browser-credential-access-resume`.
  Main checks the owner window, the request ID and that the live origin equals the displayed one,
  empties every password input of the current document and clears the tab's recorded console and
  network logs, then releases the pause. Closing the tab destroys the pause with it.
- **Accessibility.** The computer-use value sanitizer treats both `AXSecureTextField` and
  `AXPasswordField` (role or subrole) as secure.

## Saved passwords (2026-10-18)

The masked prompt can fill a password the user already saved, without the user copying it and
without the value ever reaching the renderer, the Host or the model.

- **Source.** `SavedPasswordSource` (`browserView/browserSavedPasswords.ts`) is resolved once at
  start-up: the native helper `orvlet-browser-passwords` (`packages/desktop/native/browser-passwords/
  main.swift`, built by `prepare:browser-passwords`, shipped in `Resources/browser-passwords`)
  reads `kSecClassInternetPassword` items with protocol HTTPS for the exact server and port of the
  request's origin. `accounts` returns account names only, with an `LAContext` that does not allow
  interaction (never a prompt); `password` returns one account's password, and macOS may ask the
  user to allow Orvlet to use that keychain item (the operating system's own approval). Items the
  Passwords app keeps in iCloud Keychain belong to Apple's access group and are not readable by
  other apps; those still use the paste path. Without the helper (not built, or not macOS) there
  is no source and the prompt is unchanged. An unpackaged build honors
  `ORVLET_BROWSER_PASSWORDS_TEST_STORE=<absolute JSON file>` (`{ "<https origin>": [{ account,
  password }] }`) instead, so acceptance runs use synthetic credentials and never touch the
  user's keychain; the packaged app ignores it.
- **Per-origin grant.** `BrowserPasswordGrants` keeps `{ origin, account, grantedAt, lastUsedAt? }`
  in `{userData}/browser-password-grants.json` (mode 0600, at most 200, no secret). A grant names one
  account on one exact HTTPS origin. The first use of an account on an origin needs the user's
  explicit **Allow Orvlet to use this saved password on <origin>** in the prompt; that choice
  creates the grant. Settings → Browser → **Saved passwords** lists the grants with **Revoke** and
  **Revoke all**.
- **Use and revalidation.** The prompt asks Main (`orvlet:browser-credential-saved-accounts`) for the
  saved account names of the pending request's origin; Main answers only while that request is
  pending for the asking window and its live tab still shows the bound origin
  (`BrowserCredentialFillController.pendingOrigin`). **Use saved password for <account>** sends
  `{ requestId, account, allowSite }` (`orvlet:browser-credential-fill-from-saved`). On every use Main
  re-reads the grant list (a revoke applies at once; without a grant and without `allowSite` it
  answers `needsGrant`), checks that the account is still saved for that origin (otherwise the
  grant is dropped), reads the password, checks the request's origin and the grant again after
  that await, and then calls the controller's own `submit`, so the document, owner, expiry, one-use,
  agent-script and observation-pause rules apply unchanged. The password exists only in that call;
  it is not logged, returned, cached or persisted. A human click is still required for every fill,
  in every permission mode; a grant only removes the copy and paste.
- **Verification.** `tests/browser-saved-passwords-row1376.test.ts` (grant creation, revalidation
  after revoke, item removal, changed page, other window; persistence; test-store gating; the
  helper's refusal of malformed requests without Keychain access) and the real-app fixture
  `tests/fixtures/browser-management-electron.row973-1376.mjs` (test store, synthetic password,
  model and logs scanned for it). The real login-keychain read and its macOS approval dialog are an
  owner step: they need the owner's keychain and cannot run unattended.
