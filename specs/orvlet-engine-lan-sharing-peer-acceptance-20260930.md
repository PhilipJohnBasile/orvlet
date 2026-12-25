# LAN sharing peer acceptance

This guide adds a repeatable, read-only client check for the explicit acceptance gap in
`specs/orvlet-engine-lan-sharing.md`: a second Mac on the local network must use the actual LAN
listener, not loopback or a fake engine.

## Procedure

1. On the serving Mac, load the model to share. In Settings → Model library → Engine, turn on
   **Share on the local network**, select an address for its active LAN or Tailscale interface, and
   leave **Advertise with Bonjour** on when checking discovery. Keep the status card open.
2. On a physically separate Mac on that same LAN, use Settings → Model providers → **Add provider**
   → **Other local OpenAI-compatible server**. Set its base URL to the address shown by the serving
   Mac (including `/v1`) and save the LAN key as its API key. Choose **Fetch models**, select the
   shared chat model, then send a short prompt in a new task. This checks Orvlet's real provider
   request path. The built-in Orvlet Engine provider points to this Mac's own loopback listener and
   is not the remote connection.
3. As an independent protocol check, check out the same Orvlet revision on the second Mac and run:
   `node scripts/orvlet-engine-lan-sharing-peer-acceptance.mjs`
4. Enter the base URL shown by the serving Mac (including `/v1`). For HTTPS, export the public
   certificate from the serving Mac and enter its PEM file path when asked. The client trusts that
   certificate for this run only; it does not disable certificate validation. For HTTP, the helper
   warns that the key and prompt cross the network in plain text and requires an explicit typed
   acknowledgement before asking for the key.
4. Enter the LAN key at the hidden prompt. The helper requests `GET /models`, offers the returned
   model IDs, then submits one short streamed `POST /chat/completions` request for the selected
   loaded model. It prints the response status and generated text but never prints the key.
5. Confirm on the serving Mac that its client list records the peer address and successful
   requests. Stop the Bonjour browser below after checking discovery.

Run Bonjour discovery separately on the second Mac with:
`dns-sd -B _orvlet._tcp local.`
The serving Mac's service name should appear only while sharing is on and Bonjour advertising is
enabled. Press Ctrl-C to stop discovery.

## Boundaries and evidence

- The helper is a manual acceptance client, not an Orvlet feature or a network tunnel. It does not
  start sharing, load or unload a model, edit provider settings, save credentials, or retry requests.
- It sends requests only after a person enters the server URL and confirms the HTTP warning when
  applicable. The key is read without terminal echo and is held only in the helper's memory for the
  two requests.
- It exits on its own after printing the result: the hidden key prompt restores the terminal mode
  and pauses standard input when it finishes. (Before 2026-10-14 a share with exactly one model
  left standard input flowing after the key, so the helper printed "Peer acceptance passed" and
  then waited until Ctrl-C; found by the row-476 VM peer run.)
- HTTPS uses the PEM the person selects as the sole trust anchor for that run. There is no
  insecure TLS mode.
- This guide and helper are not acceptance receipts. A run from the same Mac, loopback tests, or a
  successful build cannot establish second-device reachability or Bonjour discovery. The ledger
  stays Partial until the procedure is actually completed from another device and its result is
  recorded by the owner.
