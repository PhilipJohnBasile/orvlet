# LAN member relay

Shared transport for features where a person joins this Mac from their own device on the user's own
network: the guardian link (specs/guardian-learner-profiles.md) and lessons (specs/lesson-sessions.md).
It reuses the pairing model of rows 1477/1478: an ephemeral self-signed certificate whose SHA-256
fingerprint travels in the invitation (`https://<address>:<port>/#fp=<fingerprint>&code=<code>`), a
pinned client that checks the fingerprint before sending the code, single-use codes, bearer device
tokens, and the remote-control request checks (Host/Origin/Sec-Fetch-Site, per-source rate limits and
lockout). No accounts, nothing written to disk by Main.

## Ownership and event order

```text
member ── HTTPS ──> Main LanRelayController (listener per feature, codes bound to member references,
                    tokens; no feature state)
   POST join {code}            → code (single use, 30 min) → token bound to the reference and the name
                                 the owner chose for it (the device cannot rename itself)
   GET events?after=           → long poll on the member's version (Main)
   any other route             → relayed {requestId, feature, memberRef, memberName, route, method,
                                 query, body} to the owning window → window hands it unchanged to its
                                 Local Host owner (IGuardianService / ILessonService .handleMember)
                                 → answer {status, body, notify?, revoke?} → Main applies notify (wakes
                                 long polls) and revoke (drops codes and tokens) and answers the member
```

- Main authenticates; the Local Host owner authorizes every request and holds all state. A reference
  is chosen by the owner (`guardian:<link>`, `roster:<lesson>_<entry>`); one device per reference.
- A window owns at most one listener per feature; it ends on Stop, window close or reload, and quit.
  A result for an unknown request id is ignored; a window that does not answer in 20 s answers 504.
- Each listener serves a static, dependency-free member page with a strict content security policy.

## Verification

`tests/guardian-learner-profiles-row1513.test.ts` and `tests/lesson-sessions-row1534.test.ts` run the
real controller on loopback with pinned clients (`tests/lan-relay-harness.ts`). Not run: a LAN or
two-Mac run, the member pages in a browser, or the relay in the Electron app.
