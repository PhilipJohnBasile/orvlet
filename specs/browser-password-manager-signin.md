# Sign in with a password manager (row 2596)

Extends `specs/browser-credential-fill-v153-row1376.md`. The built-in browser's credential fill can offer a login
from a password manager the user turned on, without the agent seeing the password.

## Behavior

- **Off by default.** Settings → Browser → Saved passwords has **Sign in with 1Password**, enabled only when the
  `op` command-line tool is installed (`/opt/homebrew/bin/op`, `/usr/local/bin/op` or `/usr/bin/op`). The choice is
  stored in `{userData}/browser-password-managers.json` (`{ version: 1, enabled: [...] }`, mode 0600, no secret).
- **Offer.** When the agent asks to fill a password field (`tab.requestCredentialFill`), the masked prompt lists the
  manager's logins whose saved URL has exactly the page's origin (same scheme, host and port), labelled
  `<username> · 1Password`, next to the Keychain accounts. No login for another site is offered.
- **The manager's own approval.** Choosing an account makes Main run `op item get <id> --fields label=password
  --reveal`. 1Password shows its approval prompt in its app; if the user declines, or the vault is locked, `op`
  exits non-zero and nothing is filled ("denied"). Orvlet adds no approval of its own for that step, and the
  per-site grant and the rest of the saved-password rules (grant per origin and account, revalidation, the
  observation guard) still apply.
- **No secret leaks.** The CLI runs with `PATH` and `HOME` only: no `OP_*` variable is forwarded, so a service
  account token in the user's environment cannot skip the manager's approval. Its output is parsed and discarded,
  never logged. The password exists only inside `fillFromSaved` on its way to the credential fill's submit: it is
  not returned to a renderer, not sent to the Host, not in a tool result, transcript, log or persisted record.
- A manager that is off, missing or locked simply offers nothing and the prompt behaves as before.

## Files

`browserView/browserPasswordManagers.ts` (CLI source, enable store, registry), `browserCredentialFillIpc.ts`
(composes the registry's source and adds `orvlet:browser-passwords-set-manager`),
`packages/ui/src/settings/BrowserSavedPasswordsSettingsGroup.tsx`.

## Verification

`tests/browser-password-managers.row2596.test.ts` (a fake `op`: exact-origin filtering, approval refusal, timeout,
no `OP_*` forwarding, discarded output). Real app: `tests/fixtures/password-manager-signin-real-app.row2596.mjs`
(real Electron, a local HTTPS sign-in page, a fake `op` honored only by an unpackaged build through
`ORVLET_BROWSER_PASSWORD_MANAGER_OP`, approval refused then granted, and a search of the transcript, logs and
receipt for the password). A real 1Password account and its approval prompt need the owner at the Mac.
