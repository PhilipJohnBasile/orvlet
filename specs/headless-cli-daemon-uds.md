# Headless daemon with Unix socket control

Implemented by `orvlet serve` and `orvlet api` ([headless-server.md](headless-server.md),
"Unix-socket JSON-RPC"). The server listens on a Unix domain socket (0600, in a 0700 folder) that
speaks JSON-RPC 2.0, one object per line: `auth` first, then the same methods as the HTTP API,
including `runs.subscribe`, which streams a run's status events as `run.event` notifications.
Scripts, sidecars and subagent tooling use it without the desktop app; `orvlet api <method>` makes
one call from a shell.

The earlier simulation named `internalTransportProxiesService` was removed on 2026-09-29 and is not
part of this implementation.
