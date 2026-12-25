# MCP elicitation

## Implemented scope

An MCP server may request a form or a browser URL while one of its tools runs.
Orvlet shows the request in the task's approval area and returns the user's
validated form answer or explicit URL action. Server content never grants
authority to answer for the user.

The client declares `capabilities.elicitation = { form: {}, url: {} }`. The MCP
adapter validates URL requests and routes them to the task whose tool call asked.
The desktop interaction shows the destination and asks for an explicit decision.
Terminal, ACP and headless clients decline because they cannot open a link with
the desktop's confirmation UI.

## URL capability

All external-link platform implementations refuse unparsable URLs and schemes
other than `http:`, `https:` and `mailto:` before invoking a browser or OS opener.
This platform guard applies to ordinary message and MCP App links as well. URL
elicitation retains its stricter HTTPS-only validation before consent.

URL requests use the bundled MCP SDK's `elicitation/create` handler and carry no
form content. URL mode uses the same per-call routing, deadline, cancellation,
and one-open-request rules as forms.

## Routing

- An elicitation belongs to the task that is running one of that server's tools. The adapter keeps
  the in-flight tool calls of each server with the per-call answer handler the core supplies
  (`McpCallToolOptions.elicit`).
- When exactly one task has calls in flight on that server, the request goes to that task (the
  newest call of that task when it has several). When no call is in flight (the server asks on its
  own) or calls of several tasks are in flight on a shared connection, the adapter answers
  `decline` without showing anything: it cannot tell which task the question belongs to, and it
  never guesses.
- The request lives only as long as the tool call that asked. The adapter gives each call an abort
  signal that fires when the call settles (result, error, timeout, cancel, task stopped); the
  elicitation's signal combines it with the server's own cancellation of the request. When it fires, the
  runtime's ask ends (the pending interaction is removed from the task), the server receives `cancel`, and
  an answer the user gives afterwards is never sent — the runtime and the adapter both check the
  signal after the answer arrives.
- The call's MCP timeout keeps running while a request is open: the server's `timeoutMs` (30
  seconds by default). Orvlet does not pause it, because the call is the server's request and the
  server may be waiting on its own deadline. The form or URL prompt shows the remaining time and
  disables its accept action after the call expires. The countdown names what ends: "the form is
  cancelled" for a form, "the link request is cancelled" for a URL request. For a server whose requests need more time, raise
  its **Timeout** in Settings → MCP (`timeoutMs`), or have the server report progress while it waits
  (progress resets the idle timeout up to a hard total limit, `specs/mcp-tool-progress.md`; the
  prompt's countdown is not moved by progress).
- One elicitation per call at a time: a second `elicitation/create` during the same call while a request is
  open is declined (`MCP_ELICITATION_MAX_OPEN_PER_CALL`).
- The ask is a memory-only `PermissionRequested` event with the tool name `McpElicitation` and
  either `{ mcpElicitation: <form> }` or `{ mcpElicitationUrl: <URL request> }` on the MCP call's
  tool-call ID. The projection turns it into a `userInput` interaction with `freeText: false`; its
  resolution returns the tool row to running (a declined request does not cancel the MCP call). The
  resolved event carries only the action, never form values, URL or elicitation ID.

## URL mode

- Routing, lifetime, the call's deadline, one open request per call and "never answered for the
  user" are exactly as for forms.
- The request must contain `mode: "url"`, an absolute `url`, a non-empty `elicitationId` of at
  most 256 characters, and a string `message`. Validate the URL before showing anything: it must
  parse, be at most 2,048 characters, use `https:`, and contain no user name or password. Refuse
  `http:`, `javascript:`, `file:`, `data:`, custom schemes and unparsable values with an MCP
  invalid-params error; show no prompt. This follows the finalized [SEP-1036 URL-mode security
  requirements](https://github.com/modelcontextprotocol/modelcontextprotocol/issues/1036), which
  require HTTPS. (The earlier loopback-HTTP exception did not match SEP-1036.)
- The request appears as **MCP server "<server>" asks you to open a link** with the server's
  message as plain text, the **host** on its own line (as the URL parser reads it, punycode
  shown as is) and the **full URL** below it, both escaped like other server text, and a note
  that the page is not part of Orvlet, that Orvlet does not send it any credentials, and that it
  should be opened only if the user expected this request.
- Actions: **Open link** (the only way to accept), **Decline** and **Cancel** (Escape). Nothing is
  opened automatically, not even after the user answered another request of the same server.
  **Open link** asks the platform to open the validated URL shown in the default browser
  (`IPlatformService.openExternal`) and waits for Main's acknowledged result. It answers `accept`
  only when Main confirms the operating-system opener completed successfully. Orvlet adds no token,
  cookie, header or query parameter and never opens the page in its embedded browser. If the IPC
  call fails, the opener rejects, or Main does not confirm success, do not answer `accept`; show a
  generic error and keep the request actionable while it remains live. On Web, Orvlet still opens ordinary external links with `noopener,noreferrer`, but the browser returns `null` both when a popup is blocked and when an isolated page opens, so Web cannot positively acknowledge URL-mode opening. It returns `{ opened: false }`, leaves the elicitation unanswered, and tells the user that opening could not be confirmed ([HTML Standard](https://html.spec.whatwg.org/multipage/nav-history-apis.html#dom-open)).
- The answer sent to the server is `accept` (the user consented and Orvlet invoked the opener),
  `decline` or `cancel`; a URL-mode answer never carries content. URL-mode logs contain only the
  server name, safe host, action and mode, never the message, ID or full URL (it can carry a
  one-time code). The request exists only in the active interaction; it is not written to durable
  events, transcript, audit records or model context. Main-process opener failures must not log the
  URL because its query or fragment may contain a one-time code. Form logs retain only their
  existing server, action and field-count data.
- MCP servers may send `notifications/elicitation/complete` with the same `elicitationId` after the
  out-of-band flow finishes. It is separate from the user's consent response: Orvlet does not hold
  the tool call open for it, retry a request automatically, or claim the browser flow succeeded.
  Any future consumer of that optional notification must ignore unknown or already-completed IDs.
- Headless runs, the terminal UI, ACP editors and chat channels decline URL requests, as they do
  forms.

## Schema

The server's `requestedSchema` is a flat object of primitive properties. Orvlet supports:

| Property                                                                             | Rendered as                                                                  | Checked                                          |
| ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- | ------------------------------------------------ |
| `type: "string"`                                                                     | text field (`format: email`, `uri`, `date`, `date-time` use matching inputs) | `minLength`, `maxLength`, `format`               |
| `type: "number"` / `"integer"`                                                       | number field                                                                 | `minimum`, `maximum`, whole number for `integer` |
| `type: "boolean"`                                                                    | checkbox                                                                     | boolean                                          |
| `type: "string"` with `enum` (optional `enumNames`) or `oneOf` of `{ const, title }` | single choice                                                                | one of the values                                |
| `type: "array"` with `items.enum` or `items.anyOf` of `{ const, title }`             | multiple choice                                                              | values from the list, `minItems`, `maxItems`     |

- `title` labels the field (the property name otherwise), `description` is shown under it,
  `default` pre-fills it, and `required` fields are marked and must be filled.
- Server text (the server name, message, titles, descriptions and choice labels) is shown with
  every control, text-direction and invisible formatting character escaped as `\u{XXXX}` (line
  breaks and tabs in the message are kept), so it cannot reorder or hide what it says.
- A text field whose name or title looks like a secret (password, token, API key, secret,
  credential, auth…) is marked `sensitive`: it is a password input and shows "This looks like a
  password or key. Enter it only if you trust this server with it." MCP servers should not ask for
  secrets this way; Orvlet does not refuse it, it warns.
- A schema with nested objects, unknown types, more than 50 properties, or property names or texts
  longer than the limits in `@orvlet/shared/mcp-elicitation` is refused: the server receives an
  error (`Unsupported elicitation schema: …`) and nothing is shown.
- The accepted answer is validated against the schema three times: in the form before it can be
  sent, in the runtime when the answer arrives, and in the MCP adapter before it is returned to the
  server. Only properties of the schema are returned; optional empty fields are left out.

## Form

- The request appears where tool approvals appear (the task's approval panel) as **Request from
  MCP server "<server>"**, with the server's message as plain text (no Markdown, no links) and a
  note that the text and the fields come from the server, not from Orvlet, and that the answer is
  sent only to that server.
- Actions: **Submit** (accept, enabled when the form is valid), **Decline** and **Cancel**. Escape
  cancels. Invalid fields show their error next to the field.
- The waiting request counts as a waiting approval: the task notification, the sidebar
  indicator and the Agents page list it like other approvals.

## Never answered for the user

- Elicitation never goes through permission rules, modes, permission profiles, hooks or the
  approval reviewer, and none of them can accept it: Full access still shows the form or URL
  confirmation, an "Always allow" rule does not match it, and the reviewer never sees it.
- The core accepts an elicitation only from a `modify` broker result with no `reviewerApproval`
  metadata. If a broker result combines reviewer approval metadata with an apparent elicitation
  answer, the answer is declined; reviewer approval cannot stand in for the user's form submission
  or URL-open action.
- It has no AskUserQuestion auto-continue countdown.
- Headless runs (`orvlet -p`, `orvlet exec`), the terminal UI, ACP editors and chat channels
  decline it because they have no safe elicitation UI; a remote-control or legacy client cannot
  accept it because only the desktop interaction supplies a valid answer.
- The answer is not stored as a permission rule or written to settings. URL messages, URLs and
  elicitation IDs are not logged; form logs include only the server name, action and field count.

## Model visibility

- The model does not see the form, URL or answer directly; it sees the tool's result from the
  server as usual (MCP tool results are untrusted data).
- The transcript shows the tool call; the form and URL prompt are not persisted after they are
  answered.

## Verification

- `tests/mcp-elicitation-schema.test.ts`: schema parsing (supported and refused shapes), answer
  validation (unknown properties rejected), and the additive v4 payload field.
- `apps/orvlet-cli/packages/adapters/test/mcp-elicitation.test.ts`: a real stdio MCP server process
  (`apps/orvlet-cli/packages/adapters/test/fixtures/mcp-elicitation-fixture-server.mjs`) sees the declared capability, sends
  `elicitation/create` during a tool call, and receives accept (validated content), decline, and
  cancel; a request with no call in flight is declined; an invalid answer is never sent; an
  unsupported schema is refused.
- `apps/orvlet-cli/packages/core/test/mcp-elicitation-port.test.ts`: the port asks the broker with
  the elicitation tool name, maps modify/deny answers, rejects invalid content, and a plain
  "allow" (the answer of a permission prompt) never counts as accept.
- `apps/orvlet-cli/packages/bootstrap/test/mcp-elicitation-flow.test.ts`: end to end on the agent
  side with the real tool executor in Full access, the real MCP adapter and the fixture server: the
  projected interaction carries the form with no free text, auto-resolution or reviewer; no legacy
  reverse request is sent; the reviewer cannot resolve it; accept/decline/cancel reach the server;
  a declined form leaves the tool row running; invalid answers, Allow options and free text never
  accept.
- URL coverage: `apps/orvlet-cli/packages/adapters/test/mcp-elicitation.test.ts` with the isolated
  `mcp-elicitation-url-fixture-server.mjs` (capability declaration, active-call routing, no-call
  decline, one-open limit, invalid URL refusal, content-free answer, timeout and late-answer
  cancellation); `apps/orvlet-cli/packages/core/test/mcp-elicitation-port.test.ts` (explicit,
  content-free acceptance only); `tests/mcp-elicitation-schema.test.ts` (HTTPS and payload checks);
  `packages/ui/test/mcpElicitationUrl.test.ts` (plain text, no open until clicked, exact URL opened
  once, and decline/cancel/expiry/opener-failure behavior).
- `packages/ui/test/mcpElicitationForm.test.ts`: the rendered form marks the server's content,
  shows the message as plain text, renders every field kind, keeps Submit disabled until valid,
  sends the typed values, and sends Decline/Cancel/Escape without values.
