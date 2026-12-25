# Telegram connection rate limits

This focused contract supplements the shared messaging-channel contract in
`specs/messaging-channels.md`.

## Ownership and request flow

- Electron Main's `ChannelSupervisor` remains the only owner of a channel's connection retry loop.
- `TelegramConnector` reads Telegram Bot API `parameters.retry_after` on HTTP 429 responses from
  `getMe` and `getUpdates` and passes the requested delay to that supervisor. It does not start a
  parallel retry loop.
- After a rate-limited connection request, the supervisor records the failure through the existing
  `RestartBackoff` policy and waits for the greater of that backoff delay and Telegram's requested
  delay before reconnecting. A missing or invalid delay uses a one-second minimum. A delay from one
  through 60 seconds is honored in full; it is never shortened to an earlier retry.
- Connection rate limits remain subject to the existing repeated-failure window and stop policy.
  If Telegram asks for more than 60 seconds, automatic reconnect stops and the channel status tells
  the user to reconnect manually after the requested wait. Orvlet does not cap the delay and retry
  early.
- Disabling or removing the channel, replacing its token or quitting aborts the pending wait and
  starts no later request. Token rejection still stops immediately with the existing authentication
  error.

## Scope boundary

- This contract changes Telegram connection setup and polling only. `getMe` and `getUpdates` may
  provide the supervisor the full finite requested delay so it can decide whether to wait or stop.
- `sendMessage` and `editMessageText` keep the existing `ChannelOutbox` 60-second retry cap and
  per-chat behavior.
- A rate-limited outgoing request does not become a connection retry. No live Telegram request,
  account, credential or external message is used by local acceptance tests.

## Verification

`tests/messaging-channels-telegram-rate-limit-row565.test.ts` drives the production Telegram
connector with an injected local fetch implementation and the production supervisor. It verifies
that setup and polling 429s wait for their respective `retry_after` values, that a request above
60 seconds stops instead of retrying early, and that test shutdown aborts the pending poll. This
does not establish live Telegram account acceptance or packaged Electron acceptance.
