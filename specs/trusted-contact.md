# Trusted contact check-ins the user sends themselves

Parity row 1514 (`specs/openai-announcement-parity-2025-2026.md`, "Safety and wellbeing"),
re-scoped on 2026-10-17 from "Optional trusted-contact support workflow" (which needed a
communication service Orvlet would operate) to a local-first form: the user may name one trusted
contact, sends them an invitation themselves, records that the person agreed, and can then have
Orvlet prepare a short check-in message that the user reviews and sends from their own Mail or
Messages. Orvlet operates no messaging service, never sends a message, never contacts the person
on its own and never includes conversation content. It is not a crisis service and does not claim
to be one (`specs/openai-announcement-parity-2025-2026.md`: automatic crisis operations cannot be
represented as available).

This feature does not use or change the app lock; `specs/desktop-app-lock-v153-row-1025.md`
refers here for trusted contacts.

## Data and ownership

- The contact is one optional setting, `AppSettings.trustedContact`
  (`packages/shared/src/trusted-contact.ts`): `{ name, channel, address, status, addedAt,
  invitedAt?, acceptedAt?, lastCheckInAt? }` or `null` after removal. `channel` is `email` (Mail)
  or `messages` (Messages: a phone number or an iMessage email address). `status` is `added`,
  `invited` or `accepted`. Addresses are validated and normalised (`normalizeTrustedContactAddress`:
  an email address, or for Messages a phone number of 6–15 digits with an optional `+`). A stored
  value that does not validate reads as absent; other settings are unaffected.
- It lives in `setting.json` on this Mac, written through the settings service like every
  setting. It is not in the remote-settings-sync allowlist (`specs/remote-settings-sync.md`), so it
  is never copied to another host.
- The agent never sees it: it is not in runtime preferences, workspace instructions or any tool,
  and no tool can prepare or open a trusted-contact message.
- Logs never contain the name, the address or message text.

## Workflow (Settings → Privacy & network → Trusted contact)

1. **Add** (`TrustedContactSettingsGroup`): name, how you reach them (Email or Messages) and the
   address. Status `added`. Nothing is sent.
2. **Invite**: **Prepare invitation…** opens a review dialog with an editable invitation that
   explains what the person would receive (only messages the user reads and sends; Orvlet never
   contacts them or shares conversations; they may say no or ask to be removed). Opening it in the
   user's app sets status `invited` with the date.
3. **Acceptance**: when the person tells the user they agree, the user chooses **<name> agreed…**
   and confirms "Only confirm after <name> told you that they agree… Orvlet cannot check this for
   you." Status `accepted`. Orvlet does not verify acceptance; it records the user's statement.
4. **Check-in**: only for an accepted contact, **Prepare check-in…** opens the review dialog with
   a minimal default message ("Could you check in with me when you have a moment?") that holds no
   conversation content, location or health information. The dialog says that in immediate danger
   the user should call their local emergency number and that Orvlet contacts nobody.
5. **Removal** (revocation): **Remove…** confirms, then stores `null`. Orvlet forgets the name
   and address; no check-in can be prepared afterwards. Nothing is sent to the person.

Every draft dialog requires the checkbox "I reviewed this message and will send it myself from
Mail/Messages" before **Open in Mail/Messages** is enabled; the subject (Mail) and message are
editable (at most 120 and 1,000 characters).

## Opening a draft (Main)

`IPlatformService.prepareTrustedContactDraft({ purpose, subject?, body, reviewed: true })` →
`orvlet:trusted-contact-draft` → `createTrustedContactDraftHandler`
(`packages/desktop/src/main/trustedContactMain.ts`):

- The sender must be an Orvlet window. The request is validated (`reviewed` must be `true`).
- **The contact comes from the stored settings, never from the request**, so a renderer cannot
  redirect a message to another address. `trustedContactDraftRefusal` refuses any draft without a
  stored contact and a check-in unless the stored status is `accepted` (so a removed or not yet
  accepted contact gets nothing).
- Mail: `shell.openExternal("mailto:<address>?subject=…&body=…")`; Mail opens an unsent draft.
- Messages: the message text is written to the clipboard, then `sms:<address>` opens a new
  conversation to that handle in Messages (Messages offers no supported way to prefill text); the
  dialog tells the user to paste, review and send.
- Answer `{ opened, copied, app?, error? }`. Orvlet never sends, schedules or retries a message,
  and opening the app needs no privacy permission.

## Acceptance

- Unit tests (`tests/trusted-contact-row1514.test.ts`): address validation and normalisation;
  settings validation (a bad stored value reads as absent, `null` stays removed); the draft refusals
  (no contact, check-in before acceptance); the Mail and Messages URLs; the Main handler (untrusted
  sender, unreviewed request, the contact taken from settings even when the request names another
  address, the clipboard only for Messages, no name or address in logs).
- Real app (`tests/fixtures/trusted-contact-electron.row1514.mjs`, isolated profile, background
  acceptance, `shell.openExternal` and the clipboard replaced in Main to record instead of opening
  Mail or Messages): add a contact, prepare and open an invitation (exact `mailto:` URL), confirm
  acceptance, prepare a check-in (blocked until reviewed; edited text in the URL), switch to
  Messages (the `sms:` URL and the clipboard text), remove the contact, and check that a direct
  check-in request after removal is refused and opens nothing. `setting.json` is checked at each
  step; no message is sent and no other process is contacted.
