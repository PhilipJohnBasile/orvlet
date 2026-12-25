# herd contract

`IHerdService` (channel `herd`) is the only way into the module. Invariants the types do not express
(full behaviour: `specs/herdr-integration.md`, `specs/herd.md`):

- **Off by default.** With `herdrIntegration` off, no herdr socket is opened and every list is empty.
- **Local sockets only.** Discovery inspects paths; it never runs, installs or starts herdr and never
  uses the network. A socket must be the user's own Unix socket, not a symlink.
- **Watched, not polled.** A session is followed only while watched; a lost subscription is retried at
  most three times (1, 2, 4 s), then waits for `reconnectHerdrSession`.
- **Untrusted output.** Pane text and agent names come from other programs and are shown as text.
- **Confirmed input.** Send text and prompt carry text the user confirmed; control characters are
  removed before sending. Agent-initiated use goes through the Herd tools and their approvals.

The enabled Orvlet socket API has one lifetime-owned bounded event journal. Its stream cursor binds
snapshot, replay and live subscription; another stream or a retention gap requires a new snapshot.
Subscriber projections never own replay history. Explicit reports and recognized notification
transitions are immediate while watched; sampled screen classification retains its sampling limit.
The journal is internal and does not change renderer service contracts or grant input permissions.
