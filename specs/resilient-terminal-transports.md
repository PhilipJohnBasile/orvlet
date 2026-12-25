# Resilient Remote Terminal Transports Specification

> **Status: superseded by [remote-files.md](remote-files.md), "Remote terminal and resilient
> connections".** Implemented: automatic reconnection with backoff, persistent shells in tmux or
> GNU screen that are reattached after a drop, tunnels restored on the same ports, and folder
> tracking. Not implemented: Mosh and Eternal Terminal transports (they need `mosh-server`/`etserver`
> on the server and a client; neither is installed here). The text below is the original plan.

## Objective
Provide Panic Prompt 3-style resilient remote terminal transport management with support for Mosh, Eternal Terminal (ET), and standard SSH protocols, featuring roaming session continuity, heartbeat monitoring, exponential reconnect backoff, and transparent session resumption.

## Requirements
1. **Transports**:
   - Protocols: `ssh`, `mosh`, `et`.
   - Each session configures host, port, username, transport protocol, keepalive ping interval, and reconnection policy.
2. **Connection Lifecycle & State Machine**:
   - States: `disconnected`, `connecting`, `connected`, `reconnecting`, `failed`.
   - Continuous heartbeat ping tracking with round-trip latency measurement.
   - Detects missed pings or network disruption and triggers auto-reconnect backoff.
3. **Session Resumption & Roaming**:
   - Generates and stores session resumption tokens/nonces for Mosh and ET protocols.
   - Exponential backoff algorithm with deterministic jitter bounds and maximum attempt caps.
4. **Desktop UI Integration**:
   - Resilient Terminal Transport Dialog with status badges, latency indicators, session resumption logs, and manual reconnect/disconnect actions.
   - Quick pick command `open-resilient-transports` for quick keyboard invocation.
