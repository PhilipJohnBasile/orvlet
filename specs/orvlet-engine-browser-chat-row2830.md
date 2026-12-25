# Browser chat page of the local API (row 2830)

The Orvlet Engine's loopback listener serves one small chat page at `GET /chat`. The page is static and carries no data
or credentials, so it loads without a key. It first calls `/v1/models` without a key and shows a key field **only after the
API answers 401**; with a key it lists the models and sends chats through `/v1/chat/completions`. The key is held in the page's
memory only (never in storage, a cookie, the URL or a log) and is sent only to the page's own origin.

## Rules
- Reachable only on the loopback Host check the listener already applies (`127.0.0.1:<port>` or `localhost:<port>`), never over
  LAN sharing.
- The response has `Content-Security-Policy: default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline';
  connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`, `X-Content-Type-Options: nosniff`,
  `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`; it loads nothing from outside.
- The page's own origin (the engine's port) is accepted by the browser-origin check; a page from any other origin still needs
  the user's trusted-origin list, and every API call still needs the key (the 401 is the gate, not the page).
- No history is stored; messages exist only in the open tab.

## Verification
`tests/engine-browser-chat-row2830.test.ts` (real engine: `GET /chat` without a key answers 200 with the policy headers,
`/v1/models` without a key answers 401, with the key 200, a foreign origin is refused) and a real browser pass of the page
(receipt `docs/parity-workstreams/receipts/n12-20261031/row2830/`).

## Not run
- Streaming replies in the page (it uses non-streaming completions); attachments and reasoning display.
