# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""Typed views of the Agent Client Protocol v1 messages the Orvlet agent sends and accepts.

The sets of update kinds, stop reasons, tool kinds, tool statuses and permission option kinds are
checked against ``_schema/acp_v1.json``, which is generated from the agent's own protocol module
(see ``tests/test_schema.py`` and ``specs/python-sdk.md``).
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal, Mapping, Optional, Sequence, Tuple, Union

StopReason = Literal["end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled"]
ToolKind = Literal["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode", "other"]
ToolStatus = Literal["pending", "in_progress", "completed", "failed"]
PermissionOptionKind = Literal["allow_once", "allow_always", "reject_once", "reject_always"]

STOP_REASONS: Tuple[str, ...] = ("end_turn", "max_tokens", "max_turn_requests", "refusal", "cancelled")
TOOL_KINDS: Tuple[str, ...] = (
    "read",
    "edit",
    "delete",
    "move",
    "search",
    "execute",
    "think",
    "fetch",
    "switch_mode",
    "other",
)
TOOL_STATUSES: Tuple[str, ...] = ("pending", "in_progress", "completed", "failed")
PERMISSION_OPTION_KINDS: Tuple[str, ...] = ("allow_once", "allow_always", "reject_once", "reject_always")


def _text(value: Any) -> Optional[str]:
    return value if isinstance(value, str) else None


def _int(value: Any) -> Optional[int]:
    return value if isinstance(value, int) and not isinstance(value, bool) else None


# ---------------------------------------------------------------------------
# Content blocks the SDK sends in a prompt
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class TextBlock:
    text: str

    def to_wire(self) -> dict:
        return {"type": "text", "text": self.text}


@dataclass(frozen=True)
class ImageBlock:
    """An image as base64 data with an ``image/*`` MIME type."""

    data: str
    mime_type: str
    uri: Optional[str] = None

    def to_wire(self) -> dict:
        wire = {"type": "image", "data": self.data, "mimeType": self.mime_type}
        if self.uri is not None:
            wire["uri"] = self.uri
        return wire


@dataclass(frozen=True)
class ResourceLinkBlock:
    uri: str
    name: str
    title: Optional[str] = None
    mime_type: Optional[str] = None

    def to_wire(self) -> dict:
        wire: dict = {"type": "resource_link", "uri": self.uri, "name": self.name}
        if self.title is not None:
            wire["title"] = self.title
        if self.mime_type is not None:
            wire["mimeType"] = self.mime_type
        return wire


@dataclass(frozen=True)
class EmbeddedTextResource:
    """Text the agent should see as context, for example an unsaved editor buffer."""

    uri: str
    text: str
    mime_type: Optional[str] = None

    def to_wire(self) -> dict:
        resource: dict = {"uri": self.uri, "text": self.text}
        if self.mime_type is not None:
            resource["mimeType"] = self.mime_type
        return {"type": "resource", "resource": resource}


ContentBlock = Union[TextBlock, ImageBlock, ResourceLinkBlock, EmbeddedTextResource]


def prompt_blocks(prompt: Union[str, Sequence[ContentBlock]]) -> list:
    """Wire form of a prompt: a string becomes one text block."""
    if isinstance(prompt, str):
        return [TextBlock(prompt).to_wire()]
    blocks = [block.to_wire() for block in prompt]
    if not blocks:
        raise ValueError("A prompt needs at least one content block.")
    return blocks


# ---------------------------------------------------------------------------
# Sessions
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SessionMode:
    id: str
    name: str
    description: Optional[str] = None


@dataclass(frozen=True)
class Session:
    session_id: str
    cwd: str
    current_mode_id: Optional[str] = None
    modes: Tuple[SessionMode, ...] = ()

    @staticmethod
    def from_wire(result: Mapping[str, Any], cwd: str) -> "Session":
        modes = result.get("modes") if isinstance(result.get("modes"), Mapping) else {}
        available = modes.get("availableModes") if isinstance(modes, Mapping) else None
        return Session(
            session_id=str(result.get("sessionId", "")),
            cwd=cwd,
            current_mode_id=_text(modes.get("currentModeId")) if isinstance(modes, Mapping) else None,
            modes=tuple(
                SessionMode(id=str(mode.get("id")), name=str(mode.get("name")), description=_text(mode.get("description")))
                for mode in (available if isinstance(available, list) else [])
                if isinstance(mode, Mapping)
            ),
        )


@dataclass(frozen=True)
class SessionInfo:
    session_id: str
    cwd: str
    title: Optional[str]
    updated_at: Optional[str]

    @staticmethod
    def from_wire(raw: Mapping[str, Any]) -> "SessionInfo":
        return SessionInfo(
            session_id=str(raw.get("sessionId", "")),
            cwd=str(raw.get("cwd", "")),
            title=_text(raw.get("title")),
            updated_at=_text(raw.get("updatedAt")),
        )


@dataclass(frozen=True)
class AgentInfo:
    name: str
    title: Optional[str]
    version: Optional[str]


@dataclass(frozen=True)
class InitializeResult:
    protocol_version: int
    agent_info: Optional[AgentInfo]
    load_session: bool
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)


# ---------------------------------------------------------------------------
# Session updates (the `session/update` notifications)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class UserMessageChunk:
    session_id: str
    text: str
    message_id: Optional[str] = None
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)


@dataclass(frozen=True)
class AgentMessageChunk:
    session_id: str
    text: str
    message_id: Optional[str] = None
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)


@dataclass(frozen=True)
class AgentThoughtChunk:
    session_id: str
    text: str
    message_id: Optional[str] = None
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)


@dataclass(frozen=True)
class ToolCallContent:
    """Text content (``type == "content"``) or a file diff (``type == "diff"``)."""

    type: str
    text: Optional[str] = None
    path: Optional[str] = None
    old_text: Optional[str] = None
    new_text: Optional[str] = None


@dataclass(frozen=True)
class ToolCallLocation:
    path: str
    line: Optional[int] = None


def _tool_content(raw: Any) -> Tuple[ToolCallContent, ...]:
    items = []
    for item in raw if isinstance(raw, list) else []:
        if not isinstance(item, Mapping):
            continue
        if item.get("type") == "diff":
            items.append(
                ToolCallContent(
                    type="diff",
                    path=_text(item.get("path")),
                    old_text=_text(item.get("oldText")),
                    new_text=_text(item.get("newText")),
                )
            )
        elif item.get("type") == "content":
            inner = item.get("content")
            items.append(ToolCallContent(type="content", text=_text(inner.get("text")) if isinstance(inner, Mapping) else None))
    return tuple(items)


def _locations(raw: Any) -> Tuple[ToolCallLocation, ...]:
    return tuple(
        ToolCallLocation(path=str(item.get("path")), line=_int(item.get("line")))
        for item in (raw if isinstance(raw, list) else [])
        if isinstance(item, Mapping) and isinstance(item.get("path"), str)
    )


@dataclass(frozen=True)
class ToolCall:
    session_id: str
    tool_call_id: str
    title: str
    kind: Optional[str] = None
    status: Optional[str] = None
    content: Tuple[ToolCallContent, ...] = ()
    locations: Tuple[ToolCallLocation, ...] = ()
    raw_input: Any = None
    raw_output: Any = None
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)


@dataclass(frozen=True)
class ToolCallUpdate:
    session_id: str
    tool_call_id: str
    title: Optional[str] = None
    kind: Optional[str] = None
    status: Optional[str] = None
    content: Tuple[ToolCallContent, ...] = ()
    locations: Tuple[ToolCallLocation, ...] = ()
    raw_input: Any = None
    raw_output: Any = None
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)


@dataclass(frozen=True)
class PlanEntry:
    content: str
    priority: str
    status: str


@dataclass(frozen=True)
class Plan:
    session_id: str
    entries: Tuple[PlanEntry, ...]
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)


@dataclass(frozen=True)
class CurrentModeUpdate:
    session_id: str
    current_mode_id: str
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)


@dataclass(frozen=True)
class SessionInfoUpdate:
    session_id: str
    title: Optional[str] = None
    updated_at: Optional[str] = None
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)


@dataclass(frozen=True)
class UsageUpdate:
    session_id: str
    used: int
    size: int
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)


@dataclass(frozen=True)
class UnknownUpdate:
    """An update kind this SDK does not know; a newer agent never breaks an older SDK."""

    session_id: str
    kind: str
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)


SessionEvent = Union[
    UserMessageChunk,
    AgentMessageChunk,
    AgentThoughtChunk,
    ToolCall,
    ToolCallUpdate,
    Plan,
    CurrentModeUpdate,
    SessionInfoUpdate,
    UsageUpdate,
    UnknownUpdate,
]

#: The dataclass for each `sessionUpdate` kind the agent sends (checked by tests/test_schema.py).
UPDATE_TYPES = {
    "user_message_chunk": UserMessageChunk,
    "agent_message_chunk": AgentMessageChunk,
    "agent_thought_chunk": AgentThoughtChunk,
    "tool_call": ToolCall,
    "tool_call_update": ToolCallUpdate,
    "plan": Plan,
    "current_mode_update": CurrentModeUpdate,
    "session_info_update": SessionInfoUpdate,
    "usage_update": UsageUpdate,
}


def parse_session_update(params: Mapping[str, Any]) -> SessionEvent:
    """Turns the params of a `session/update` notification into a typed event."""
    session_id = str(params.get("sessionId", ""))
    update = params.get("update")
    if not isinstance(update, Mapping):
        return UnknownUpdate(session_id=session_id, kind="", raw={})
    kind = update.get("sessionUpdate")
    raw = dict(update)
    if kind in ("user_message_chunk", "agent_message_chunk", "agent_thought_chunk"):
        content = update.get("content")
        text = _text(content.get("text")) if isinstance(content, Mapping) else None
        cls = UPDATE_TYPES[kind]
        return cls(session_id=session_id, text=text or "", message_id=_text(update.get("messageId")), raw=raw)
    if kind in ("tool_call", "tool_call_update"):
        common = dict(
            session_id=session_id,
            tool_call_id=str(update.get("toolCallId", "")),
            kind=_text(update.get("kind")),
            status=_text(update.get("status")),
            content=_tool_content(update.get("content")),
            locations=_locations(update.get("locations")),
            raw_input=update.get("rawInput"),
            raw_output=update.get("rawOutput"),
            raw=raw,
        )
        if kind == "tool_call":
            return ToolCall(title=_text(update.get("title")) or "", **common)
        return ToolCallUpdate(title=_text(update.get("title")), **common)
    if kind == "plan":
        entries = tuple(
            PlanEntry(content=str(entry.get("content", "")), priority=str(entry.get("priority", "")), status=str(entry.get("status", "")))
            for entry in (update.get("entries") if isinstance(update.get("entries"), list) else [])
            if isinstance(entry, Mapping)
        )
        return Plan(session_id=session_id, entries=entries, raw=raw)
    if kind == "current_mode_update":
        return CurrentModeUpdate(session_id=session_id, current_mode_id=str(update.get("currentModeId", "")), raw=raw)
    if kind == "session_info_update":
        return SessionInfoUpdate(
            session_id=session_id, title=_text(update.get("title")), updated_at=_text(update.get("updatedAt")), raw=raw
        )
    if kind == "usage_update":
        return UsageUpdate(session_id=session_id, used=_int(update.get("used")) or 0, size=_int(update.get("size")) or 0, raw=raw)
    return UnknownUpdate(session_id=session_id, kind=str(kind), raw=raw)


# ---------------------------------------------------------------------------
# Approvals
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class PermissionOption:
    option_id: str
    name: str
    kind: str


@dataclass(frozen=True)
class PermissionRequest:
    """A `session/request_permission` request: the agent asks before a tool runs."""

    session_id: str
    tool_call_id: str
    title: str
    tool_kind: Optional[str]
    raw_input: Any
    options: Tuple[PermissionOption, ...]
    external_content_sources: Tuple[str, ...] = ()
    raw: Mapping[str, Any] = field(repr=False, default_factory=dict)

    @staticmethod
    def from_wire(params: Mapping[str, Any]) -> "PermissionRequest":
        tool_call = params.get("toolCall") if isinstance(params.get("toolCall"), Mapping) else {}
        options = tuple(
            PermissionOption(option_id=str(option.get("optionId")), name=str(option.get("name", "")), kind=str(option.get("kind", "")))
            for option in (params.get("options") if isinstance(params.get("options"), list) else [])
            if isinstance(option, Mapping) and isinstance(option.get("optionId"), str)
        )
        metadata = params.get("_meta") if isinstance(params.get("_meta"), Mapping) else {}
        external_content = metadata.get("orvlet/externalContent") if isinstance(metadata, Mapping) else None
        raw_sources = external_content.get("sources") if isinstance(external_content, Mapping) else None
        external_content_sources = tuple(source for source in raw_sources if isinstance(source, str)) if isinstance(raw_sources, list) else ()
        return PermissionRequest(
            session_id=str(params.get("sessionId", "")),
            tool_call_id=str(tool_call.get("toolCallId", "")),
            title=_text(tool_call.get("title")) or "",
            tool_kind=_text(tool_call.get("kind")),
            raw_input=tool_call.get("rawInput"),
            options=options,
            external_content_sources=external_content_sources,
            raw=dict(params),
        )

    def option(self, kind: str) -> Optional[PermissionOption]:
        """The first offered option of this kind (``allow_once``, ``reject_once`` …), if any."""
        return next((option for option in self.options if option.kind == kind), None)


@dataclass(frozen=True)
class ApprovalDecision:
    """What an approval handler answers: one offered option, or ``cancel`` (a deny)."""

    option_id: Optional[str]

    @staticmethod
    def select(option_id: str) -> "ApprovalDecision":
        return ApprovalDecision(option_id=option_id)

    @staticmethod
    def cancel() -> "ApprovalDecision":
        return ApprovalDecision(option_id=None)

    def to_wire(self) -> dict:
        if self.option_id is None:
            return {"outcome": {"outcome": "cancelled"}}
        return {"outcome": {"outcome": "selected", "optionId": self.option_id}}


@dataclass(frozen=True)
class PromptResult:
    stop_reason: str
    events: Tuple[SessionEvent, ...]

    @property
    def text(self) -> str:
        """The agent's streamed answer text of this turn."""
        return "".join(event.text for event in self.events if isinstance(event, AgentMessageChunk))


@dataclass(frozen=True)
class ExternalContentResult:
    """Whether external text started a turn or joined its guide inbox."""

    delivery: Literal["started", "joined"]
    stop_reason: Optional[StopReason]
    events: Tuple[SessionEvent, ...] = ()
