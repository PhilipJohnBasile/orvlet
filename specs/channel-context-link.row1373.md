# Explicit links from chat channels to an existing Orvlet task

This is the v153 design for row 1373. Once integrated, its behavioral details must be folded into `specs/messaging-channels.md` and this focused note can remain as the implementation decision record.

## Goal and identity

The shared agent context is an existing Orvlet conversation: its `sessionId` is the task identity. Desktop conversation UI, phone remote control and voice already act on that session. An allowed direct-message conversation can join the same session through an explicit, one-use link code; Main must not synthesize a new agent/session identity or copy conversation content between channels.

## Ownership and flow

- The user selects a task from the live Agents page list in Messaging Channels Settings and asks Main for a random one-time code. Main owns the short-lived challenge in memory. It contains the selected `taskId`, expiration and a random code; no prompt or task content is copied.
- Main accepts `/link <code>` only from a direct message whose sender has already passed the existing channel allowlist. The code is normalized, compared without logging it, bound to the issuing task and consumed once.
- Main asks a window to validate that the exact task is still open and resolvable using the Agents page entry and its `workspaceIdentity?.trim() || workspacePath`, `remoteSessionId`, and conversation lease. The window returns a bounded success/failure only. Main persists the `(channelId, chatId) → taskId` mapping only after validation succeeds.
- The next ordinary message from that chat uses the existing `task.send` path and therefore continues the same session. The code cannot change task mode, permissions, approvals, project routing or session state.

## Invariants and failure semantics

- Codes are cryptographically random, short-lived, one-use, memory-only, and never logged. Generating a new code does not change any link. Expired, unknown, reused, stale-task and wrong-owner cases fail closed.
- Pairing a chat sender remains a separate allowlist action. A link code never authorizes a sender and an allowlisted sender does not receive a code automatically.
- The chat link remains in the existing encrypted-store file's non-secret link list. Removing a channel removes its links as before. Restart discards unused link codes and preserves accepted links.
- Main owns link metadata and challenges, not task/session state. The Local Host remains the only owner of the live session and tool admission. Replies, approvals, stop behavior, lease routing and stale-run defenses keep their current single-owner path.
- Remote task routing is based on the selected live `AgentManagerEntry`; matching a filesystem path alone never authorizes a remote session.

## Tests and acceptance

Focused tests must exercise code expiry/one-use behavior, allowlist/direct-message gating, stale task and owner refusal, persistence, cross-platform chat linking, and continuation through the existing renderer/Local Host path. Local protocol fakes cannot establish connectivity or behavior against live platform accounts; real-account and packaged-app gates must be identified separately.

## Teams boundary

Superseded 2026-10-18: Teams is implemented with a loopback-only Bot Framework messaging endpoint
that the user's own forwarder targets, with Bot Framework JWT validation for the user's App ID
(specs/messaging-channels.md, "Connectors"). Orvlet still provides no hosted relay and opens no
LAN or public port. Live Teams tenants, Azure Bot registration and the forwarder are owner steps.

## Implementation (2026-10-18)

Folded into specs/messaging-channels.md ("Continuing one task across channels"). Main:
`AgentContextLinkCodes` (`agentContextLink.row1373.ts`) owned by `MessagingChannelsController`,
the `createContextLink` Settings command (returns `contextLink: { code, expiresAt }`), `/link` in
`parseChatCommand` and `ChannelRouter.joinTask`, and the `task.link` window method. Renderer:
`MessagingChannelsHost` answers `task.link` from its live Agents page entries, and Settings →
Messaging channels → **Continue a task in a chat** (`ContextLinkForm`) issues the code.
