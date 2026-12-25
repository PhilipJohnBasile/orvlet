# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""Python SDK for the Orvlet agent (specs/python-sdk.md).

``OrvletClient`` drives the agent CLI over its stdio JSON-RPC protocol (Agent Client Protocol v1);
``orvlet.mcp_bridge.BridgeClient`` talks to a running Orvlet app through its MCP bridge. Standard
library only; nothing here approves a tool call unless your handler says so.
"""

__version__ = "0.1.0"

from ._jsonrpc import ConnectionClosedError, OrvletError, OrvletRpcError  # noqa: E402
from .approvals import allow_once_if, deny_all  # noqa: E402
from .client import OrvletClient, PromptStream, ProtocolError, resolve_cli_command  # noqa: E402
from .types import (  # noqa: E402
    AgentMessageChunk,
    AgentThoughtChunk,
    ApprovalDecision,
    CurrentModeUpdate,
    EmbeddedTextResource,
    ExternalContentResult,
    ImageBlock,
    PermissionOption,
    PermissionRequest,
    Plan,
    PromptResult,
    ResourceLinkBlock,
    Session,
    SessionInfo,
    SessionInfoUpdate,
    TextBlock,
    ToolCall,
    ToolCallUpdate,
    UnknownUpdate,
    UsageUpdate,
    UserMessageChunk,
)

__all__ = [
    "AgentMessageChunk",
    "AgentThoughtChunk",
    "ApprovalDecision",
    "ConnectionClosedError",
    "CurrentModeUpdate",
    "EmbeddedTextResource",
    "ExternalContentResult",
    "ImageBlock",
    "OrvletClient",
    "OrvletError",
    "OrvletRpcError",
    "PermissionOption",
    "PermissionRequest",
    "Plan",
    "PromptResult",
    "PromptStream",
    "ProtocolError",
    "ResourceLinkBlock",
    "Session",
    "SessionInfo",
    "SessionInfoUpdate",
    "TextBlock",
    "ToolCall",
    "ToolCallUpdate",
    "UnknownUpdate",
    "UsageUpdate",
    "UserMessageChunk",
    "__version__",
    "allow_once_if",
    "deny_all",
    "resolve_cli_command",
]
