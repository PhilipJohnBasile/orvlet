# Reply delivery deadlines for slow consumers (row 2411)

Status: implemented; real-socket tests. Applies to the loopback server and the LAN gateway.

## Problem

A reply writer (`HTTPReply.write`, `OllamaWire.write`) looped on blocking `write(2)` calls. The only bound was the
300 s `SO_SNDTIMEO` per call, and a call that moves one byte resets it. A client that stops reading, or reads a few
bytes per minute, held its generation, its concurrency permit and its model slot indefinitely.

## Contract

1. **Stall limit.** A reply write that makes no progress (the kernel accepts no byte) for `stallSeconds` fails.
   Default 30 s, `ORVLET_ENGINE_DELIVERY_STALL_SECONDS` (0 disables, for tests of the old behavior only).
2. **Request deadline.** When `ORVLET_ENGINE_REQUEST_DEADLINE_SECONDS` is set (> 0, default unset = none), every
   request on a connection gets an absolute deadline `start + seconds`, registered per file descriptor when the
   request begins and cleared when it ends. A reply write still pending at the deadline fails even when the
   consumer keeps trickling bytes.
3. A failed write returns `false`, exactly as a closed peer does, so the existing path applies: the stream is
   cancelled, the trace records `.cancelled`, the connection closes and the permit is released. Nothing else changes
   for a healthy consumer; output bytes and ordering are untouched.
4. The descriptor is non-blocking only for the length of one write (macOS ignores `MSG_DONTWAIT` on a full send buffer, on unix and TCP sockets alike); the wait uses `send` plus `poll(POLLOUT)` with the smaller of the stall and remaining-deadline
   budgets; no thread spins and no socket option or blocking mode changes.
5. Nothing is logged with payload. `ReplyDelivery.abandoned` counts abandoned writes by reason (`stall`, `deadline`).
6. The LAN gateway shares the stall limit through its writer; the request deadline is registered only for loopback
   connections.

## Verification

`ReplyDeliveryRow2411Tests`: socketpair stall abort, trickle deadline abort, healthy delivery, and the loopback
server cancelling a never-reading client's generation within the stall window.
