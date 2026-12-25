# Headless server, attach and web UI

Implemented by `orvlet serve`, `orvlet attach` and the server's web dashboard. The behavior,
ownership, security rules and tests are specified in [headless-server.md](headless-server.md).

- `orvlet serve` runs the agent without the desktop app (each run is an `orvlet acp` session) behind
  a loopback-only, token-authenticated HTTP API and a Unix-socket JSON-RPC API.
- `orvlet attach` is a terminal client of that API; it works locally and through an SSH tunnel.
- `GET /` serves a static dashboard with a strict Content-Security-Policy; the page holds no data
  and keeps the pasted device token only in the tab's `sessionStorage`.
- The earlier in-memory simulation described here before 2026-09-29 was removed and is not part of
  this implementation.
