# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""The Python SDK keeps outside text on its explicit, untrusted ACP method."""

import json
import sys
from pathlib import Path

import pytest

from orvlet import ApprovalDecision, OrvletClient

AGENT = str(Path(__file__).with_name("fake_external_content_agent_v153.py"))


def client_for(tmp_path, **kwargs):
    log = tmp_path / "external-agent.jsonl"
    env = {"PATH": "/usr/bin:/bin", "FAKE_EXTERNAL_AGENT_LOG": str(log)}
    return OrvletClient([sys.executable, AGENT], env=env, **kwargs), log


def records(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def test_external_content_starts_or_joins_and_uses_a_distinct_wire_method(tmp_path):
    client, log = client_for(tmp_path)
    with client:
        session = client.new_session(str(tmp_path))
        events = []
        started = client.add_external_content(session.session_id, "alert text", source="monitor", on_event=events.append)
        assert started.delivery == "started"
        assert started.stop_reason == "end_turn"
        assert started.events == tuple(events)
        assert started.events[0].text == "Started safely"

        joined = client.add_external_content(session.session_id, "more data", source="join")
        assert joined.delivery == "joined"
        assert joined.stop_reason is None

    outgoing = [record["received"] for record in records(log) if "received" in record]
    requests = [message for message in outgoing if message["method"] == "_orvlet/session/external_content"]
    assert [item["params"] for item in requests] == [
        {"sessionId": "s1", "source": "monitor", "content": "alert text"},
        {"sessionId": "s1", "source": "join", "content": "more data"},
    ]
    assert all(message["method"] != "session/prompt" for message in requests)


def test_external_content_permission_metadata_is_visible_to_the_handler(tmp_path):
    seen = []

    def approve(request):
        seen.append(request)
        return ApprovalDecision.select(request.option("allow_once").option_id)

    client, log = client_for(tmp_path, approval_handler=approve)
    with client:
        session = client.new_session(str(tmp_path))
        result = client.add_external_content(session.session_id, "write only if approved", source="approval")
    assert result.delivery == "started"
    assert len(seen) == 1
    assert seen[0].external_content_sources == ("approval",)
    assert [option.kind for option in seen[0].options] == ["allow_once", "reject_once"]
    answer = next(record["permission_answer"] for record in records(log) if "permission_answer" in record)
    assert answer["result"] == {"outcome": {"outcome": "selected", "optionId": "allow_once"}}


def test_external_content_validates_bounds_before_writing_to_the_agent(tmp_path):
    client, log = client_for(tmp_path)
    with client:
        session = client.new_session(str(tmp_path))
        before = len(records(log))
        for source, content in [
            ("", "text"),
            ("\nsource", "text"),
            ("x" * 81, "text"),
            ("😀" * 41, "text"),
            ("source", ""),
            ("source", "x" * 32_001),
            ("source", "😀" * 16_001),
        ]:
            with pytest.raises(ValueError):
                client.add_external_content(session.session_id, content, source=source)
        assert len(records(log)) == before


def test_generated_schema_contains_the_external_content_extension():
    schema_path = Path(__file__).parents[1] / "orvlet" / "_schema" / "acp_v1.json"
    schema = json.loads(schema_path.read_text(encoding="utf-8"))
    request = schema["requests"]["_orvlet/session/external_content"]
    source = request["properties"]["source"]
    content = request["properties"]["content"]
    assert (source["minLength"], source["maxLength"]) == (1, 80)
    assert (content["minLength"], content["maxLength"]) == (1, 32_000)
