# Orvlet Engine loopback API port selection

This is the focused behavior contract for v153 parity row 537. The production loopback API stays owned by `LocalModelServer`; Main publishes only the port that server reports after it has bound successfully.

## Decision (2026-10-01 review)

An earlier draft preferred ports 8000–8009. That was rejected. On macOS, a socket with `SO_REUSEADDR` can bind `127.0.0.1:8000` while another server listens on `0.0.0.0:8000`, and then takes over loopback traffic meant for that server. Orvlet itself probes `127.0.0.1:8000` for vLLM/oMLX (`providerLocalRuntimeDetection.ts`, `localModelsShared.ts`), so it would also discover its own engine as an external runtime. No row requirement needs a fixed port: the desktop reads the bound port from the `ready` control message.

## Behavior

- Bind only to `127.0.0.1`.
- Production (`EngineMain`) asks the kernel for an ephemeral port (port 0) and publishes that bound port in `ready`. It is used for the Host check, the LAN-sharing upstream and the local API-key gateway. `LocalModelServer.automaticLoopbackPortCandidates` is `[0]`.
- Port choice is process-local and is not persisted. A restarted engine performs selection again and can report a different port.
- `LocalModelServer` still accepts an explicit ordered candidate list (tests and future callers). Before it binds a nonzero candidate, it probes that port on `0.0.0.0` and `::` without `SO_REUSEADDR`. If either address is in use, it skips the candidate as occupied. An address-in-use result advances to the next candidate. Other socket setup errors fail startup with the failing port and reason. A port can never be taken from a server that listens on the wildcard address.
- Existing in-process/test servers that request port 0 continue to use a kernel-assigned loopback port directly. LAN sharing keeps its separate user-preferred port range and bind address behavior.
- Selection and fallback tests bind loopback or wildcard test sockets only. They never open a LAN listener, change sharing state or use ports Orvlet probes for other runtimes (8000, 11434, 1234, 8080).
