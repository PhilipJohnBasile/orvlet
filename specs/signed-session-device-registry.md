# Device registry and signed session binding

Two device registries exist:

- **Remote control of the desktop app** ([remote-control.md](remote-control.md)): paired devices with
  hashed tokens, per-source lockouts and revocation.
- **Headless server** ([headless-server.md](headless-server.md), "Authentication, roles and signed
  run grants"): paired devices with hashed tokens, a role each (`view`, `start`, `admin`),
  per-peer lockouts and revocation, managed with `orvlet serve devices`. Every change to a run
  (message, approval, cancel, close) needs the device token and an HMAC-SHA256 grant, signed with the
  server's private key, that binds that run to that device. A grant does not work with another
  device's token, dies when its device is revoked, and every grant dies when the key is rotated.
  Admin grants for another device's run are recorded in the run's events.

Signed per-session binding applies to the headless server; remote control of the desktop app keeps
its own per-action authorization and does not use grants.
