# LM Studio MCP via API Specification

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Purpose
Define the architecture and session isolation guarantees for server-side MCP integrations accessed via inference APIs, addressing Parity Ledger Row 670 (LM Studio: MCP via API (server-side integrations)).

## Context & Principles
LM Studio and modern inference endpoints support attaching server-side MCP integrations directly to API inference requests (`/api/v1/...` or `/v1/chat/completions`).
In Orvlet (`AGENTS.md`):
1. **Isolated Workspace Identity**: Workspace identity is strictly defined as `workspaceIdentity?.trim() || workspacePath`. API MCP requests cannot blur, mix, or merge local and remote workspace scopes merely because filesystem paths match or because tools share common names.
2. **Authenticated Host-Owned Routing**: API-accessible MCP integrations must be explicitly declared and authorized within the host. Unconfigured or unauthorized integrations are strictly rejected.
3. **Execution Guardrails**: When an API client requests a tool invocation through an MCP integration endpoint, execution must honor the integration's declared allowlist and session authentication tokens.
4. **Auditability**: Every invocation via the MCP API gateway generates an immutable audit record containing request IDs, timestamps, isolated workspace boundaries, tool names, and exit statuses.

## Data Structures & Validation
- `LmStudioMcpApiIntegration`:
  - `id`: Unique integration identifier.
  - `name`: Display name.
  - `endpoint`: Target MCP endpoint or transport URL.
  - `workspaceIdentity`: Bound workspace identity (strictly formatted).
  - `enabled`: Activation toggle.
  - `supportedTools`: Allowlist of exposed MCP tool names.
  - `authToken?`: Optional bearer/secret token required to invoke the integration.
  - `allowedOrigins`: Origins or client IP addresses allowed to call this integration.
- `LmStudioMcpApiRequest`:
  - `requestId`: Unique request identifier.
  - `integrationId`: Target integration ID.
  - `workspaceIdentity`: Workspace identity asserting execution context.
  - `toolName`: Invoked tool name.
  - `parameters`: Invocation arguments.
  - `authToken?`: Client-supplied authorization token.
- `LmStudioMcpApiResponse`:
  - `requestId`: Matching request identifier.
  - `integrationId`: Integration identifier.
  - `success`: Boolean indicating execution outcome.
  - `result?`: Tool execution return payload.
  - `error?`: Detailed error description if invocation was denied or failed.
  - `isolatedWorkspaceIdentity`: Sanitized workspace identity under which execution took place.
  - `timestamp`: UNIX timestamp of completion.

## Verification & Audit
- Accessible via Quick Pick `open-lmstudio-mcp-api`.
- Dialog provides integration configuration, security token validation, workspace isolation review, and an execution audit log.
