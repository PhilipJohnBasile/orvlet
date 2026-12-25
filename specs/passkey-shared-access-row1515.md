# Passkey-gated shared access (row 1515)

## Scope and identity owner

An explicitly enabled shared service on this Mac may require a WebAuthn passkey.
The identity owner is this Mac's local Orvlet profile: credentials belong to that
profile and protect only services the user explicitly enables on this Mac. No
vendor account, remote identity provider or network identity service is
introduced or contacted. The one shared surface named for this slice is the
Orvlet Engine LAN sharing surface (`specs/orvlet-engine-lan-sharing.md`).

This slice lands the relying-party and gate-decision module in desktop Main
(`packages/desktop/src/main/passkeySharedAccess.row1515.ts`) with virtual-
authenticator verification.

## Wiring (LAN sharing surface)

`createOrvletEngineLanSharing` accepts an optional `PasskeySharedAccess`; Main
(`packages/desktop/src/main/index.ts`) constructs one sealed with the same
OS-backed credential encryption as the LAN key, stored beside the LAN sharing
settings, and passes it in. The LAN sharing service exposes the enrollment,
sign-in, session/credential revocation and recovery-code operations, includes
credential/session summaries (never tokens) in its view, and — only while
passkey gating is on — refuses `start` and `revealKey` without a session token
that `authorize` accepts. With gating off (default) those paths behave exactly
as before. Demanding a passkey session per HTTP request inside the Swift LAN
gateway remains follow-on work (see "Not in this slice").

## Settings UI and Host routing (wave 4)

The passkey operations travel the same path as every other LAN-sharing action:
shared Host request/result operations (`lanPasskey*` in
`@orvlet/shared/orvlet-engine`), answered in Main by
`answerOrvletEngineRequest` against the LAN sharing service's
`LanPasskeyMethods`, bridged by `orvletEngineMainBridge`, exposed on
`OrvletEnginePort` and as `*OrvletEngineLanPasskey*` settings operations.
Request/result shapes are schema-validated at the shared boundary; session and
recovery secrets appear only in the direct answer to the operation that mints
them (sign-in, recovery generate/redeem), never in views or state.
Settings → Model library → Engine → Share on the local network shows a passkey
section when the view carries passkey summaries: gating toggle, credential and
session lists with revoke actions, enrollment and sign-in through
`navigator.credentials` (base64url ↔ `ArrayBuffer` conversion in the UI), and
recovery-code generate/redeem. A minted session token is kept only in component
memory and attached to Start sharing and Copy key while gating is on. Where
WebAuthn is unavailable the enrollment/sign-in actions are hidden and the rest
still works. The Swift gateway per-HTTP-request demand is unchanged: the LAN
key remains the enforced credential there.

## Behavior

- Off by default. With passkey gating off, `authorize` allows and the shared
  service behaves exactly as today.
- Enrollment: `beginRegistration` issues a single-use, expiring challenge for
  the local profile. `finishRegistration` accepts only an attestation with
  format `none`, a matching challenge, an allowed origin, the configured RP id
  hash, the user-present flag and an ES256 (P-256) COSE public key. The stored
  record is the credential id, public key coordinates, signature counter,
  label and creation time. Attestation formats other than `none` and
  algorithms other than ES256 are refused, never silently accepted.
- Sign-in: `beginAuthentication` issues a single-use, expiring challenge naming
  the enrolled credentials. `finishAuthentication` verifies the ES256
  signature over `authenticatorData || SHA-256(clientDataJSON)`, the
  challenge, origin, RP id hash and user-present flag. An assertion from an
  unenrolled or revoked credential is refused. A signature counter that does
  not increase (replayed or cloned authenticator) is refused. Success mints a
  session with an expiry (default 8 hours); only the SHA-256 hash of the
  session token is stored.
- Sessions and revocation: sessions are listed with their expiry. Revoking a
  session makes its token fail `authorize` at once. Revoking a credential
  revokes its sessions and refuses its future assertions, while other enrolled
  credentials still work. An expired session fails `authorize`.
- Recovery: a second enrolled credential signs in normally. A one-time local
  recovery code can be generated (shown once, only its hash stored); redeeming
  it mints a session exactly once, a second use is refused, and the redemption
  is recorded in the visible history. History records enrollments, sign-ins,
  revocations and recovery use without credential material or tokens.
- Storage: all state is sealed with the OS-backed credential encryption
  (`EncryptionPort`, as in `channelsStore.ts`) into one 0600 file
  (`{version: 1, sealed}`). Without OS encryption nothing is written (fail
  closed). No credential material is written outside that sealed store; public
  keys are stored inside it too. Challenges are memory-only.

## Virtual authenticator verification

`tests/passkey-shared-access-row1515.test.ts` drives a local software
authenticator that speaks the real ceremonies: CBOR attestation objects with a
COSE ES256 key, `authenticatorData` with RP id hash, flags and signature
counter, `clientDataJSON` with challenge and origin, and DER ECDSA signatures
from a real P-256 key pair. It covers enrollment, sign-in, unenrolled and
cloned-counter refusal, session listing with expiry, expired-session refusal,
session and credential revocation (other credentials still work), one-time
recovery, gating-off behavior, and that the on-disk file holds no plaintext
credential or token material. A software authenticator does not prove hardware
attestation, platform passkey sync or a physical FIDO2 key; those stay owner
hardware steps.

## Not in this slice

- The Swift engine LAN gateway does not yet demand a passkey session per HTTP
  request; its LAN key remains the enforced credential there, and the Main-side
  gate above guards starting the share and revealing that key.
  `tests/orvlet-engine-lan-sharing.test.ts` must keep passing.
- No physical security key, Touch ID platform authenticator or second-client
  verification.
