# Exactly-once command replay (row 2059, ThinkRail parity)

`RequestReplayCache` (`packages/shared/src/request-replay-cache.ts`) is a protocol-agnostic primitive: the
first execution of a request id is stored, a re-sent id returns the first result (including a rejection)
instead of running twice, and results are freed only on client acknowledgement (`acknowledge`) or when the
client restates its unresolved ids (`restateUnresolved`). It is clean-room code; no ThinkRail file is copied.

Wiring: the Host's `sendConversationCommandV4` (`orvletAgentService.ts`) keeps one cache per workspace,
remote session and client id, so a re-sent command id returns the first execution's ack instead of the
runtime's `duplicate`. A failed first execution (transport error) is not cached, so a retry runs again. The
client transport (`agentConversationTransport.ts`) sends `ackedCommandIds` for results it has received and
`unresolvedCommandIds` for ids it still holds; the Host frees acknowledged ids, and every other stored result
of that client when ids are restated. Runtime CommandInbox admission ordering and owner/lease routing are
unchanged: the cache sits in front of them.

Executed: `tsx --test packages/shared/test/request-replay-cache.row2059.test.ts` and
`tsx --test packages/services/test/commandReplayHost.row2059.test.ts` (real built agent over stdio, scripted
loopback model: first ack accepted, replay deepEqual to it, ack frees, restate frees).
Not run: a real remote Host reconnect over the network.
