# SPDX-License-Identifier: Apache-2.0
# Copyright 2026 Orvlet contributors.
"""Offline training-input audit for pretokenized ChatML and recorded speculation receipts."""

import argparse
from dataclasses import dataclass
import json
import math
import re
import sys


MAX_REQUEST_BYTES = 16 * 1024 * 1024
MAX_TOKENS = 1_000_000
MAX_FRAME_TOKEN_IDS = 32
DEFAULT_MAX_TURNS = 64
RUNAWAY_THINK_CHARS = 6_000
ROLES = frozenset(("system", "user", "assistant", "tool"))
_TOOL_ERROR = re.compile(r"\bERROR\s*:|\b(?:REJECTED|SyntaxError|apply_failed|invalid\s+test_paths)\b", re.IGNORECASE)
_THINK_TAG = re.compile(r"</?think>")


def _integer(value, name, maximum, minimum=0):
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"{name} must be an integer between {minimum} and {maximum}.")
    return value


def _ids(value, name, maximum, *, allow_empty=False):
    if not isinstance(value, list) or not (int(not allow_empty) <= len(value) <= maximum):
        raise ValueError(f"{name} must be a token array of at most {maximum} entries.")
    for item in value:
        _integer(item, name, 0xFFFFFFFF)
    return value


def _object(value, name, required, optional=()):
    if not isinstance(value, dict) or not required <= value.keys() or value.keys() - required - set(optional):
        raise ValueError(f"{name} has missing or unexpected fields.")
    return value


@dataclass(frozen=True)
class Frame:
    role: str
    content_start: int
    end: int


@dataclass(frozen=True)
class Layout:
    start_token: int
    end_token: int
    headers: dict
    outside_tokens: frozenset
    omission_ids: list
    grouped_tool_header: list | None = None
    tool_response_start: list | None = None
    tool_response_end: list | None = None

    @classmethod
    def parse(cls, raw, roles):
        raw = _object(
            raw,
            "layout",
            {"startToken", "endToken", "headers", "outsideFrameTokens", "toolOmissionIds"},
            {"groupedToolHeader", "toolResponseStart", "toolResponseEnd"},
        )
        start = _integer(raw["startToken"], "startToken", 0xFFFFFFFF)
        end = _integer(raw["endToken"], "endToken", 0xFFFFFFFF)
        if start == end:
            raise ValueError("ChatML start and end token IDs must differ.")
        markers = {start, end}
        grouped_header = None
        resp_start = None
        resp_end = None
        if any(k in raw for k in ("groupedToolHeader", "toolResponseStart", "toolResponseEnd")):
            if not all(k in raw for k in ("groupedToolHeader", "toolResponseStart", "toolResponseEnd")):
                raise ValueError("Grouped tool layout requires groupedToolHeader, toolResponseStart, and toolResponseEnd.")
            grouped_header = _ids(raw["groupedToolHeader"], "groupedToolHeader", MAX_FRAME_TOKEN_IDS)
            resp_start = _ids(raw["toolResponseStart"], "toolResponseStart", MAX_FRAME_TOKEN_IDS)
            resp_end = _ids(raw["toolResponseEnd"], "toolResponseEnd", MAX_FRAME_TOKEN_IDS)
            if markers.intersection(grouped_header) or markers.intersection(resp_start) or markers.intersection(resp_end):
                raise ValueError("Grouped tool delimiters cannot include ChatML markers.")
        required_headers = set(r for r in roles if not (grouped_header is not None and r == "tool"))
        headers = _object(raw["headers"], "headers", required_headers, ROLES)
        for role, token_ids in headers.items():
            _ids(token_ids, f"{role} header", MAX_FRAME_TOKEN_IDS)
            if markers.intersection(token_ids):
                raise ValueError("Role headers cannot include ChatML markers.")
        for role, tokens in headers.items():
            if any(other != role and sequence[:len(tokens)] == tokens for other, sequence in headers.items()):
                raise ValueError("Role headers must be distinct and cannot overlap by prefix.")
        outside = frozenset(_ids(raw["outsideFrameTokens"], "outsideFrameTokens", MAX_FRAME_TOKEN_IDS, allow_empty=True))
        omission = _ids(raw["toolOmissionIds"], "toolOmissionIds", MAX_FRAME_TOKEN_IDS)
        if markers.intersection(outside) or markers.intersection(omission):
            raise ValueError("Out-of-frame and omission tokens cannot include ChatML markers.")
        return cls(start, end, headers, outside, omission, grouped_header, resp_start, resp_end)


def _scan_grouped_tool_frame(tokens, start_index, end_index, tool_count, layout):
    """Parse `tool_count` consecutive `<tool_response>...</tool_response>` segments inside one grouped frame."""
    segments = []
    pos = start_index
    rs = layout.tool_response_start
    re_ = layout.tool_response_end
    for seg_i in range(tool_count):
        while pos < end_index and tokens[pos] in layout.outside_tokens:
            pos += 1
        if tokens[pos:pos + len(rs)] != rs:
            raise ValueError(f"Missing grouped tool_response start delimiter for tool segment {seg_i}.")
        body_start = pos + len(rs)
        pos = body_start
        found_end = -1
        while pos + len(re_) <= end_index:
            if tokens[pos:pos + len(re_)] == re_:
                found_end = pos
                break
            pos += 1
        if found_end < 0:
            raise ValueError(f"Missing grouped tool_response end delimiter for tool segment {seg_i}.")
        segments.append(Frame("tool", body_start, found_end))
        pos = found_end + len(re_)
    if any(token not in layout.outside_tokens for token in tokens[pos:end_index]):
        raise ValueError("Unexpected trailing tokens inside grouped tool frame.")
    return segments


def _scan(tokens, roles, layout):
    frames = []
    index = 0
    total = len(tokens)
    turn = 0
    while turn < len(roles):
        role = roles[turn]
        while index < total and tokens[index] in layout.outside_tokens:
            index += 1
        if index >= total or tokens[index] != layout.start_token:
            raise ValueError(f"Missing ChatML start marker for turn {turn}.")
        index += 1
        if role == "tool" and layout.grouped_tool_header is not None:
            group_end_turn = turn + 1
            while group_end_turn < len(roles) and roles[group_end_turn] == "tool":
                group_end_turn += 1
            header = layout.grouped_tool_header
            content_start = index + len(header)
            if tokens[index:content_start] != header:
                raise ValueError(f"ChatML grouped tool header does not match at turn {turn}.")
            index = content_start
            while index < total and tokens[index] != layout.end_token:
                if tokens[index] == layout.start_token:
                    raise ValueError(f"Nested ChatML start marker in turn {turn}.")
                index += 1
            if index == total:
                raise ValueError(f"Missing ChatML end marker for turn {turn}.")
            frames.extend(_scan_grouped_tool_frame(tokens, content_start, index, group_end_turn - turn, layout))
            index += 1
            turn = group_end_turn
            continue
        header = layout.headers[role]
        content_start = index + len(header)
        if tokens[index:content_start] != header:
            raise ValueError(f"ChatML header does not match source role for turn {turn}.")
        index = content_start
        while index < total and tokens[index] != layout.end_token:
            if tokens[index] == layout.start_token:
                raise ValueError(f"Nested ChatML start marker in turn {turn}.")
            index += 1
        if index == total:
            raise ValueError(f"Missing ChatML end marker for turn {turn}.")
        frames.append(Frame(role, content_start, index))
        index += 1
        turn += 1
    if any(token not in layout.outside_tokens for token in tokens[index:]):
        raise ValueError("Extra ChatML frame or unexpected trailing tokens.")
    last = frames[-1]
    if last.content_start == last.end:
        raise ValueError("The final assistant turn has no supervised content.")
    return frames


def _compact(tokens, frames, omission_ids, budget, tail_from):
    needed = len(tokens) - budget
    if needed <= 0:
        return tokens, []
    result = []
    compacted_turns = []
    cursor = 0
    for turn, frame in enumerate(frames[:tail_from]):
        if frame.role != "tool":
            continue
        removable = frame.end - frame.content_start - len(omission_ids)
        if removable <= 0:
            continue
        saved = min(needed, removable)
        result.extend(tokens[cursor:frame.end - len(omission_ids) - saved])
        result.extend(omission_ids)
        cursor = frame.end
        compacted_turns.append(turn)
        needed -= saved
        if needed == 0:
            result.extend(tokens[cursor:])
            return result, compacted_turns
    raise ValueError("The context budget cannot fit the preserved turns and tool framing.")


def validate_trajectory_horizon(roles, max_turns=DEFAULT_MAX_TURNS):
    ceiling = _integer(max_turns, "maxTurns", MAX_TOKENS, minimum=1)
    if roles.count("assistant") > ceiling:
        raise ValueError(f"The trajectory exceeds its {ceiling}-turn assistant decision horizon.")


def has_runaway_think(text):
    """Detect an unclosed reasoning block whose body reaches the truncation threshold."""
    openings = []
    for tag in _THINK_TAG.finditer(text):
        if tag[0] == "<think>":
            openings.append(tag.end())
        elif openings:
            openings.pop()
    return bool(openings and len(text) - openings[0] >= RUNAWAY_THINK_CHARS)


def find_masked_assistant_turns(roles, turn_texts):
    """Attribute errors in every response of a tool batch to its source assistant turn."""
    if not isinstance(turn_texts, list) or len(turn_texts) != len(roles):
        raise ValueError("turnTexts must contain one source text per role.")
    if any(not isinstance(text, str) for text in turn_texts):
        raise ValueError("turnTexts entries must be strings.")
    masked = set()
    assistant = None
    for index, (role, text) in enumerate(zip(roles, turn_texts, strict=True)):
        if role == "assistant":
            assistant = index
            if has_runaway_think(text):
                masked.add(index)
        elif role == "tool":
            if assistant is not None and _TOOL_ERROR.search(text):
                masked.add(assistant)
        else:
            assistant = None
    return masked


def audit_chatml(request):
    required = {"inputIds", "roles", "maxSequenceLength", "tailFromTurn", "layout"}
    request = _object(request, "ChatML request", required, ("turnTexts", "maxTurns"))
    tokens = _ids(request["inputIds"], "inputIds", MAX_TOKENS)
    roles = request["roles"]
    if not isinstance(roles, list) or not roles or len(roles) > len(tokens):
        raise ValueError("roles must be a nonempty array of source roles.")
    if any(not isinstance(role, str) or role not in ROLES for role in roles):
        raise ValueError("ChatML source roles must be system, user, assistant or tool.")
    if roles[0] not in ("system", "user") or "user" not in roles or roles[-1] != "assistant":
        raise ValueError("The sample must begin with a prompt and end with a complete assistant turn.")
    validate_trajectory_horizon(roles, request.get("maxTurns", DEFAULT_MAX_TURNS))
    masked = find_masked_assistant_turns(roles, request["turnTexts"]) if "turnTexts" in request else set()
    budget = _integer(request["maxSequenceLength"], "maxSequenceLength", MAX_TOKENS, minimum=2)
    tail_from = _integer(request["tailFromTurn"], "tailFromTurn", len(roles) - 1)
    layout = Layout.parse(request["layout"], roles)

    frames = _scan(tokens, roles, layout)
    tokens, compacted = _compact(tokens, frames, layout.omission_ids, budget, tail_from)
    if compacted:
        frames = _scan(tokens, roles, layout)
    mask = [0] * len(tokens)
    spans = []
    for turn, frame in enumerate(frames):
        if frame.role == "assistant" and turn not in masked and frame.content_start < frame.end:
            spans.append([frame.content_start, frame.end + 1])
            mask[frame.content_start:frame.end + 1] = [1] * (frame.end + 1 - frame.content_start)
    return {
        "inputIds": tokens,
        "lossMask": mask,
        "assistantSpans": spans,
        "compactedToolTurns": compacted,
        **({"maskedAssistantTurns": sorted(masked)} if "turnTexts" in request else {}),
    }


_KFLASH_LOG = re.compile(
    r"^[ \t]*(?:\[[^\]\r\n]*\][ \t]*)?(?P<label>dflash|lilicorr|kflash):[ \t]*"
    r"(?P<rate>[0-9]+(?:\.[0-9]+)?)[ \t]*(?:tok|tokens?)/cyc(?:le)?"
    r"(?:[ \t]+over[ \t]+(?P<cycles>[0-9]+)[ \t]+cycles?)?[ \t]*$",
    re.IGNORECASE | re.MULTILINE,
)
MAX_CYCLES = (1 << 53) - 1


def _structured_kflash(response):
    for key in ("usage", "kapitsa", "kflash"):
        if not isinstance(response, dict):
            raise ValueError("Invalid structured KFlash telemetry.")
        if key not in response:
            return None
        response = response[key]
    if not isinstance(response, dict) or "cycles" not in response:
        raise ValueError("Invalid structured KFlash telemetry.")
    cycles = _integer(response["cycles"], "KFlash cycles", MAX_CYCLES, minimum=1)
    source = response.get("source")
    if source is not None and (not isinstance(source, str) or not source or len(source) > 128):
        raise ValueError("Invalid KFlash proposal source.")
    return {"source": "structured", "proposalSource": source, "cycles": cycles, "acceptedTokensPerCycle": None}


def audit_kflash(request):
    request = _object(request, "KFlash request", {"response"}, ("closedLog",))
    closed_log = request.get("closedLog", "")
    if not isinstance(closed_log, str):
        raise ValueError("closedLog must be a string.")
    structured = _structured_kflash(request["response"])
    if structured is not None:
        return structured
    matches = _KFLASH_LOG.finditer(closed_log)
    match = next(matches, None)
    if match is None:
        return None
    if next(matches, None) is not None:
        raise ValueError("The closed log contains multiple KFlash measurements.")
    rate = float(match["rate"])
    if not math.isfinite(rate):
        raise ValueError("The accepted token rate must be finite.")
    cycles = None
    if match["cycles"] is not None:
        cycles = _integer(int(match["cycles"]), "Logged KFlash cycles", MAX_CYCLES, minimum=1)
    return {
        "source": "closed-log",
        "proposalSource": match["label"],
        "cycles": cycles,
        "acceptedTokensPerCycle": rate,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("kind", choices=("chatml", "kflash"), help="Audit one recorded request from stdin.")
    options = parser.parse_args(argv)
    try:
        content = sys.stdin.buffer.read(MAX_REQUEST_BYTES + 1)
        if len(content) > MAX_REQUEST_BYTES:
            raise ValueError("The input audit request exceeds 16 MiB.")
        try:
            request = json.loads(content)
        except (UnicodeDecodeError, ValueError, RecursionError):
            raise ValueError("The input audit request is not valid JSON.") from None
        audit = audit_chatml if options.kind == "chatml" else audit_kflash
        print(json.dumps({"ok": True, "result": audit(request)}, allow_nan=False))
        return 0
    except ValueError as error:
        print(json.dumps({"ok": False, "error": str(error)}))
        return 1


if __name__ == "__main__":
    sys.exit(main())
