# SDK session reattach and client capability hub (row 2560)

The Node SDK opens a session without starting a second runtime under one that is already running,
and routes capability requests to the first connected client that registered them.

## Session reattach

`OrvletAcpClient.openSession({ cwd, sessionId?, onUpdate?, definitions?, options? })`:

- **This client already has the session open.** The method returns
  `{ sessionId, reattached: true, running, turnId? }` and does not send `session/new`,
  `session/load` or `session/resume`. When a turn is running, `running` is true and `turnId` is the
  live turn's id when the runtime has already reported it; the caller keeps receiving that turn's
  updates through the handle it started with.
- **The stored session exists in `cwd`.** It is resumed (`session/resume`, or `session/load` when an
  update callback is given) and reported as `reattached: true, running: false`.
- **The stored session is gone** (`-32002`) or no id was given. A new session is created and reported
  as `reattached: false`.
- Any other refusal (another folder, a subagent session, a remote workspace) is rethrown unchanged;
  the SDK never silently creates a second session to hide it.

`openSession` is the only method that can return an already-open session. `newSession` keeps its
meaning: it always sends `session/new`.

## Client capability hub

`OrvletClientCapabilityHub` (exported with `OrvletCapabilityUnavailableError`) holds capability
registrations. A capability is a named handler a connected client offers to the rest of the
program.

- `client.registerCapability(name, handler)` registers through the client's hub (a private hub by
  default, or `OrvletAcpClientOptions.capabilityHub` to share one between several clients). It
  returns a function that removes that registration.
- `client.requestCapability(name, params)` (or `hub.request(name, params)`) delivers to the **first
  connected registration in registration order**. A disconnected client is skipped; a request never
  broadcasts to several clients.
- With no connected registration the request rejects immediately with
  `OrvletCapabilityUnavailableError`: the message names the capability, names the clients that
  registered it but are not connected, and says how to register it
  (`client.registerCapability("<name>", handler)`) and keep the client connected. An unknown
  capability says that no client registered it.
- Registering the same capability again on one client replaces that client's handler. Removing or
  replacing a registration never removes a newer one.
- `capabilityConnected` is false once the client's agent process has ended or its handshake failed;
  `canServeCapability` answers whether a request would be delivered now.
- The hub is in-process state only: nothing is written to disk, sent to the agent or shared between
  programs.

## Verification

- `sdk/node/test/client-capabilities-row2560.test.ts`: registration order, disconnected clients
  skipped, first connected wins, the actionable error, replacement and removal.
- `sdk/node/test/session-reattach-row2560.test.ts` against the real `orvlet acp` with a scripted
  model: `openSession` on a session whose turn is running returns `reattached` and `running` without
  a second model request; two real clients share a hub and the request moves to the second only when
  the first closes, then fails with the actionable message when both are closed.
