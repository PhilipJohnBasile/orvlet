# Llama Server Tools and MCP Servers Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Purpose
Define the architecture and host delegation guarantees for server tools (`--tools`) and MCP servers (`--mcp-servers-config`), addressing Parity Ledger Row 650 (llama.cpp: Server tools (`--tools`), MCP servers (`--mcp-servers-config`)).

## Context & Principles
In standard llama.cpp and inference servers, `--tools` allows the server to expose agent tools, and `--mcp-servers-config` passes an MCP servers configuration file enabling tool execution.
In Orvlet's architecture (`AGENTS.md`):
1. **Single Session Owner**: The inference engine is an inference worker, NOT a second session owner. Tool calls arriving via remote or server-side interfaces must be delegated through the owning Local Host and existing approval machinery.
2. **Permission & Approval Pause**: Server tool requests cannot bypass the user's permission settings. Risky operations or un-allowed tools pause execution pending explicit approval from the owning workspace host.
3. **Bounded Leases & Replay Defense**: Admitted tool execution leases have strict time-to-live (`admittedLeaseTtlMs`). Expired leases cannot execute tools.
4. **Exactly-Once Execution**: Every admitted tool call is registered with a unique `callId` and executed at most once, preventing duplication or replay loops.

## Data Structures & Validation
- `LlamaServerToolsConfig`:
  - `enabled`: Global toggle for server tools gateway.
  - `toolsFlag`: Equivalent to `--tools` flag enabling tool exposition.
  - `mcpServersConfigPath?`: Path to `--mcp-servers-config` JSON file.
  - `allowedTools`: List of tool names automatically allowed without interactive prompt.
  - `requireApproval`: Whether tools outside the allowlist must wait for host approval.
  - `admittedLeaseTtlMs`: Maximum lifetime (in milliseconds) of an admitted tool execution lease (default: 60,000ms).
- `LlamaMcpServerDefinition`:
  - `id`: Unique identifier for the MCP server.
  - `name`: Display name of the MCP server.
  - `command`: Command executable for stdio transport.
  - `args`: Arguments passed to the executable.
  - `env`: Environment variable overrides.
  - `tools`: Declared tools exported by this MCP server.
- `LlamaServerToolCall`:
  - `callId`: Unique identifier for the invocation.
  - `toolName`: Invoked tool name.
  - `arguments`: Serialized parameters for tool execution.
  - `requestedAt`: UNIX timestamp of invocation request.
  - `clientSessionId`: Calling client or engine session ID.
- `LlamaServerToolExecution`:
  - `callId`: Matching tool call ID.
  - `toolName`: Invoked tool.
  - `status`: `'pending_approval' | 'approved' | 'rejected' | 'executed' | 'failed'`.
  - `approvedAt?`: UNIX timestamp of approval.
  - `executedAt?`: UNIX timestamp of completion.
  - `result?`: Output payload if successful.
  - `error?`: Error message if rejected or failed.
  - `leaseToken?`: Cryptographic or nonce lease token verifying host authorization.

## Verification & Audit
- All server tool invocations and MCP configuration reads are recorded in an audit log with timestamps, parameters, approval signatures, and results.
- Accessible in the workbench UI via `open-llama-server-tools`.
