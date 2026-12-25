# Contacting Philip about Orvlet and Wisp

## Public surface

Both sites link to `/contact/` from the main navigation and footer. Display Philip John Basile’s
address [pbasile@basilecom.com](mailto:pbasile@basilecom.com) as selectable text and an ordinary
email link that works without JavaScript. With scripting, let visitors copy the address or prepare
a message with their name, reply address, site-specific topic, optional organization and message.

## Privacy and delivery

The visitor reviews the draft and presses Send in their email app. The page never submits data
to a server, opens an email app on load, writes drafts to storage, requests an account or
displays a delivery receipt. Keep the site’s native form submission policy at `form-action 'none'`.
Do not request mail credentials. Use a fixed recipient. Prefix the subject with the site and encode
the topic and body separately. Keep user-entered text out of the page URL, logs and telemetry.

Label each field and announce validation errors. Preserve the text on the page after handoff.
A visitor with only a name or address filled in must be prompted to write a message before
copying. Open generated drafts in a separate browsing context so webmail can leave the form intact.
Warn visitors to omit sensitive material and use a private channel for security reports. Provide a
copy button and a selectable plain-text fallback when clipboard access fails. For a draft too long
to carry reliably in a link, explain the limit before opening the mail app and provide the complete
message to paste. Never silently truncate a message or put its contents in another recipient field.

## Verification

Test each site's topics, exact recipient, subject and body including non-ASCII text, keyboard use,
narrow layouts and disabled scripting. Check that submitting or copying causes no HTTP request.
Verify the generated link without actually sending mail. Desktop app data and permissions are
unrelated to this flow.
