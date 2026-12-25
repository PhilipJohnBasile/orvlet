# SIP call-control adapter verified against a local protocol double (row 1536)

## Goal

Connect a user-configured SIP endpoint through a Local Host-owned adapter: authenticated
incoming-call admission, deduplicated events, visible ringing/accepted/transfer/ended states,
approved transfer and reliable termination — verified end-to-end against a loopback SIP
user-agent fixture (textual SIP messages), with a real provider call a separate user-authorized
gate. Credentials stay user-supplied; this row creates no account, spends nothing, and enables no
public listener.

## Behavior

- `@orvlet/shared/sip-call-control` owns the call state machine; `@orvlet/shared/sip-call-control-node`
  owns event authentication (HMAC-SHA256 over the canonical event, constant-time comparison). The
  shared secret comes from the user's own SIP configuration; it is never logged or defaulted.
- `parseSipMessage` turns a SIP request/response into a call event: `INVITE` → `invite`,
  `180 Ringing` → `ringing`, `200` for an `INVITE` CSeq → `remote-accepted`, `REFER` →
  `transfer-requested`, `202` for a `REFER` CSeq → `transfer-acknowledged`, a `NOTIFY` reporting
  the transfer's final `200` → `transfer-completed`, a `NOTIFY` reporting any other final code →
  `transfer-failed`, `BYE` → `bye`, `CANCEL` → `cancel`. The event id is `Call-ID + CSeq +
  method`, so a retransmission is the same event.
- The controller admits an event only when its signature verifies, its id has not been seen, its
  `Call-ID` matches the current call (or starts one by `invite`), the transition is legal from
  the current state, and authorization has not been revoked. Every refusal is returned with a
  named reason (`unsigned-or-forged`, `duplicate`, `revoked`, `unknown-call`, `out-of-order`);
  a refused event never changes the visible state. `revoke()` ends admission immediately.
- Visible states are `idle`, `ringing`, `in-call`, `transfer-acknowledged`, `transferred` and
  `ended`, each with one display label. A transfer moves `in-call → transfer-acknowledged` only
  after the local user approves a named target (`approveTransfer`); an acknowledged transfer is
  labelled "Transfer requested — not yet handed off" and is never displayed as a completed human
  handoff. Only `transfer-completed` shows "Transferred"; `transfer-failed` returns to `in-call`
  with the failure visible in the result. Local decisions (`acceptCall`, `rejectCall`, `hangUp`)
  are the single owner of their transitions and are refused from the wrong state.
- The Local Host SIP connector (below, "Transport") binds a real SIP transport to this controller
  when the user connects their own SIP account. A real provider call stays a separate
  user-authorized gate. Importing or testing these modules starts no socket.

## Verification (state machine)

- `tests/sip-call-control.row1536.test.ts`: fixture INVITE/ring/accept/hangup produces the exact
  visible state sequence; a failed transfer returns to `in-call` and never shows "Transferred";
  an acknowledged transfer is not labelled a completed handoff; duplicate and forged-signature
  events are rejected without state change; revoking authorization ends admission; out-of-order
  and unknown-call events are refused by name.

## Product wiring (2026-10-18)

The Local Host adapter surface is `createSipCallAccess` (`packages/services/src/system/sipCallAccess.ts`) on the system service: one `SipCallController` per Host, `getSipCallState`, `ingestSipMessage` (plain SIP text + hex HMAC, verified with the user-configured `ORVLET_SIP_SHARED_SECRET`; with no secret configured every event is refused as `unsigned-or-forged`) and `sipLocalDecision` (accept / reject / hang-up / approve-transfer / revoke). The transport connector (below) was added on 2026-10-24. Settings → Voice → SIP calls (`SipCallSettingsGroup`, `useSipCall` hook) shows the visible state label and the local-decision buttons.

## Transport (2026-10-24)

`packages/services/src/system/sipConnector.ts` (call handling), `sipTransport.ts` (sockets, client transactions, timers), `sipConnectorMessages.ts` (types, pure builders) and `sipWire.ts` (pure SIP/2.0
parsing, serialization, TCP framing by Content-Length and MD5 digest authentication) form the
Local Host-owned connector. The system service exposes `connectSip(config)` and `disconnectSip()`;
`getSipCallState()` adds `connection` (phase `disconnected | connecting | registered | failed`,
server, transport, user name, registration expiry, error, and the last 20 admitted or refused
events with their refusal reason).

- **Configuration** is the user's own account: server host and port, `udp` or `tcp`, user name,
  password, optional digest user name, domain and registration lifetime (60–3600 s, default 300).
  The password is held in the Host's memory for that connection only. It is never persisted,
  logged or returned in the view. One account is connected at a time; Connect replaces the
  previous connection after unregistering it.
- **Sockets.** UDP binds an ephemeral port. TCP opens one connection to the server. When the
  server resolves to a loopback address, the socket is bound to 127.0.0.1 only. Otherwise it is an
  outbound socket to the user's own registrar. No port is opened for inbound connections. Every
  request is sent to the configured server, which acts as the outbound proxy.
- **Registration.** REGISTER carries a Contact whose user part is a random per-connection token
  (`orvlet-<20 hex>`). The connector answers one 401/407 MD5 digest challenge (with `qop=auth` when
  offered). It refuses any other digest algorithm instead of falling back. It refreshes at 80% of
  the granted lifetime. A refusal, a missing final response (64·T1) or a closed TCP connection
  sets `failed` with an English message. There is no reconnect loop: the user connects again.
  Disconnect sends REGISTER with Expires 0 (bounded to 2 s) and closes the sockets.
- **Admission of incoming requests.** A request counts as authenticated only when both hold:
  - it arrives from the configured server (the UDP source address and port, or the connector's
    own TCP connection);
  - its Request-URI user is this connection's contact token.

  If either fails, the request goes to the controller as `unsigned-or-forged`, is answered 403 and
  changes nothing. The controller then applies its dedupe, call, order and revocation rules.
  - A retransmitted request (same Call-ID, CSeq and method) is a `duplicate`. The connector
    re-sends the response it already sent.
  - `unknown-call` is answered 481.
  - Revoked or forged requests are answered 403.
  - An out-of-order INVITE is answered 486. Any other out-of-order request is answered 403.
- **Calls (Orvlet is the called party).**
  - INVITE → 100 Trying and 180 Ringing (visible "Incoming call ringing"). Orvlet never answers by
    itself.
  - The local Accept sends 200 OK with an SDP answer marked `a=inactive`. Calls are signalling
    only: no audio is captured or played. The local Reject sends 603. Hang up while ringing sends
    603. On UDP, final responses are retransmitted until ACK (T1 doubling to T2, at most 64·T1).
  - Hang up in a call sends BYE and waits for its final response (UDP retransmissions within
    64·T1). The visible state is ended either way, and the result's `confirmed` says whether the
    far end answered.
  - Remote BYE → 200 and ended. CANCEL while ringing → 200 for the CANCEL, 487 for the INVITE, and
    ended.
- **Transfer.**
  - The local Approve transfer (named target, checked by the controller) sends REFER with
    `Refer-To` and `Referred-By`. Its 202 enters the controller as `transfer-acknowledged`, shown
    as "Transfer requested — not yet handed off".
  - A NOTIFY whose sipfrag is provisional (1xx) is answered 200 and changes nothing.
  - A final 2xx NOTIFY is "Transferred". After it, Orvlet leaves the call (RFC 5589 §6): BYE on its
    own leg, then the controller's hang-up shows "Call ended", recorded as "BYE after transfer".
  - Any other final code returns to "In call" with the failure notice.
  - A REFER sent by the far end is only a proposal shown to the user. It is answered 603 ("Approve
    the transfer in Orvlet"), and Orvlet hands the call off only through its own approved REFER.
- OPTIONS → 200. Other methods → 501.
- **Settings → Voice → SIP calls** gains an account form (server, port, UDP/TCP, user name,
  password, Connect/Disconnect), the connection phase and error, and the last five events with
  their admission result. While connecting or registered, it reads the Host state once a second.
  Accept, Reject, Hang up, Revoke and Approve transfer go through the connector when it is
  registered.

## Verification (transport)

- `tests/sip-connector.row1536.test.ts`: the connector runs through `createSystemService` against
  the loopback SIP user-agent fixture (`tests/support/sipFixtureServer.ts`, a digest registrar and
  the far-end UA) over real UDP and over real TCP sockets on 127.0.0.1. It covers:
  - digest registration;
  - a forged Request-URI refused 403, and on UDP a spoofed source port refused too;
  - a retransmitted INVITE deduplicated and its 180 re-sent;
  - Accept → 200 with SDP;
  - REFER → 202 shown as not handed off, a provisional NOTIFY ignored, a failed NOTIFY back to
    "In call", and a completed NOTIFY → "Transferred" → transferor BYE → "Call ended";
  - local hang-up BYE, on UDP with the first BYE dropped so the retransmission is answered;
  - remote BYE, CANCEL → 487, revoke → 403, unknown call → 481, and disconnect → Expires 0;
  - a wrong password → `failed` with no registration.
- Container acceptance (`tests/fixtures/sip-asterisk-acceptance.row1536.mts`; config in
  `tests/fixtures/sip-asterisk/`): Asterisk 23.5.0 PJSIP (`andrius/asterisk`) in a local container,
  published on 127.0.0.1 only. Orvlet's connector registers over TCP, and a far-end caller UA
  (`tests/support/sipCaller.ts`) calls `orvlet` through the server. It covers:
  - wrong-password refusal;
  - the contact listed with its token;
  - ringing, Accept and a bridged call;
  - an approved blind transfer to `desk` (REFER/202/NOTIFY 200 → Transferred → BYE);
  - local hang-up relayed to the caller;
  - caller CANCEL → 487;
  - unregister on Disconnect.

  UDP through the container is not exercised: the colima/lima port forwarder carries TCP only. UDP
  is verified with the loopback fixture.
- A real provider account and call remain a separate user-authorized step.

## Product wiring, earlier evidence

- `tests/wave3-wiring-a.row1530-1536-1454.test.ts`: drives signed fixture messages through `createSystemService` and asserts the visible label sequence, duplicate/forged rejection, revocation, and that an acknowledged transfer is never labelled "Transferred".
