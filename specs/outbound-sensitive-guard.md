# Outbound sensitive-data guard

Row 1814 (v537 comparator refresh; extends the approval flow of `specs/tool-approvals.md`). Before
the agent sends a message or a form on the user's behalf, a local check looks at what would leave
the machine. Nothing is uploaded or classified remotely; the check is deterministic code in
`packages/shared/src/outbound-sensitive-guard.ts` and runs in the agent's permission flow
(`core/src/tool/executor/outbound-sensitive-permission.ts`). No new setting: it is always on.

## What is checked

The text a call would send, for these tools (`outboundPayload`):

- `AccountWrite` with `mail_send` or `slack_post` (subject, body, text; routing fields such as the
  recipient list are not content);
- a Browser Use `node_repl` cell: the text it types or fills into a page (the same `enteredTexts`
  the URL-provenance check reads);
- `computer_use_type_text`;
- an MCP tool whose own name is a send verb (`send`, `post`, `reply`, `forward`, `submit`,
  `publish`, `message`, `email`, `mail`, `dm`, `comment`): every string argument except routing
  fields.

Reads, file writes and every other tool are not checked.

## What is withheld

| Kind | Examples | Rule |
| --- | --- | --- |
| Card number | Issuer-valid, Luhn-valid 13 to 19 digit numbers | Never sent by the agent |
| Government ID | US social security number and ITIN, UK National Insurance number, Canadian SIN (Luhn), and a number after a passport, driver's licence, national ID, tax ID or Aadhaar label | Never sent by the agent |
| Health detail | Diagnosis, prescription, medication dose, lab result, therapy, conditions such as diabetes or cancer | Sent only when the user instructed it (below) |
| Personal-finance detail | Bank account, routing number, IBAN, salary, credit score, tax return, mortgage and loan amounts | Sent only when the user instructed it |

**Explicit instruction.** A health or finance detail passes only when the user's own words in this
task (messages, task input, approved entries; `userTextOf`, the same record the URL-provenance
check uses) contain a send instruction (send, email, message, post, reply, forward, share, tell,
submit, fill in …) **and** raise the same kind of detail themselves, and every figure in the
detail (an amount, a dose) is one the user wrote. A detail the model brings from a file, a web page
or its own words is withheld.

## What happens

The call is refused in every mode (Full access and Turbo included), after any allow rule or hook,
and a hook that rewrites the input is checked again. Nothing is sent. The user sees the refusal as
a denied call in the transcript, and the model receives the same text:

```
Not sent: Orvlet's outbound check held back this message before it left this Mac. Withheld:
- a card number ending 1111: card numbers and government IDs are never sent by the agent.
- a health detail (“…diagnosed with type 2 diabetes…”): you did not ask to send health or personal-finance details.
Tell the user what was withheld. They can send it themselves, or ask you in their own words to send that detail (health and personal-finance details only).
```

A card number or ID is shown only as its kind and last four characters; health and finance details
show the matched phrase with a little context. The refusal carries rule id `outbound.sensitive`.

## Limits

Detection is by shape and keywords, so it can miss a detail written another way and can hold back
an ordinary message that uses one of the words. A browser cell whose typed text cannot be read
statically is handled by the URL-provenance check, not this one. Messages the user types
themselves are not touched.

## Verification

`apps/orvlet-cli/packages/core/test/outbound-sensitive-guard-row1814.test.ts`: detection of each
kind and clean text; the explicit-instruction rule (no instruction, send without the topic,
matching instruction, a figure the user did not write); every checked tool; and the real tool
executor refusing an MCP send in Ask, Edit, Full access and Turbo with an allow rule present and
nothing sent.
