# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""OrvletClient against a scripted fake ACP agent (no Node, no model)."""

import json
import sys
from pathlib import Path

import pytest

from orvlet import (
    AgentMessageChunk,
    AgentThoughtChunk,
    ApprovalDecision,
    OrvletClient,
    OrvletRpcError,
    Plan,
    ProtocolError,
    UnknownUpdate,
    UsageUpdate,
    allow_once_if,
)

FAKE_AGENT = str(Path(__file__).with_name("fake_agent.py"))


def client_for(tmp_path, **kwargs):
    log = tmp_path / "agent.log"
    env = {"PATH": "/usr/bin:/bin", "FAKE_AGENT_LOG": str(log), **kwargs.pop("extra_env", {})}
    return OrvletClient([sys.executable, FAKE_AGENT], env=env, **kwargs), log


def entries(log):
    return [json.loads(line) for line in log.read_text().splitlines()]


def test_initialize_session_prompt_stream_and_unknown_updates(tmp_path):
    client, log = client_for(tmp_path)
    with client:
        assert client.initialize_result.agent_info.name == "fake"
        assert client.initialize_result.load_session is True
        session = client.new_session(str(tmp_path))
        assert session.session_id == "s1"
        assert session.current_mode_id == "build"
        assert [mode.id for mode in session.modes] == ["build", "plan"]
        seen = []
        result = client.prompt(session.session_id, "hello", on_event=seen.append)
        assert result.stop_reason == "end_turn"
        assert result.text == "Hello there"
        assert [type(event) for event in result.events] == [
            AgentThoughtChunk,
            AgentMessageChunk,
            AgentMessageChunk,
            UnknownUpdate,
            Plan,
            UsageUpdate,
        ]
        assert seen == list(result.events), "on_event saw every update before the prompt returned"
        assert result.events[3].kind == "future_update_kind"
        assert result.events[4].entries[0].content == "Say hello"
        assert client.ignored_lines == 1
        streamed = client.stream(session.session_id, "hello")
        assert [type(event) for event in streamed][1] is AgentMessageChunk
        assert streamed.result.stop_reason == "end_turn"
        sessions = client.list_sessions(str(tmp_path))
        assert [(item.session_id, item.title) for item in sessions] == [("s1", "Hi")]
    sent = [entry["received"] for entry in entries(log) if "received" in entry]
    init = sent[0]
    assert init["method"] == "initialize"
    assert init["params"]["protocolVersion"] == 1
    assert init["params"]["clientInfo"]["name"] == "orvlet-python"
    assert init["params"]["clientCapabilities"] == {"fs": {"readTextFile": False, "writeTextFile": False}, "terminal": False}
    assert any(entry.get("eof") for entry in entries(log)), "closing the client closed the agent's stdin"


def test_callback_errors_never_stop_the_turn(tmp_path):
    client, _ = client_for(tmp_path)
    with client:
        session = client.new_session(str(tmp_path))

        def boom(_event):
            raise RuntimeError("callback failed")

        result = client.prompt(session.session_id, "hello", on_event=boom)
        assert result.stop_reason == "end_turn"
        assert len(client.callback_errors) == len(result.events)


def permission_answers(log):
    return [entry["permission_answer"] for entry in entries(log) if "permission_answer" in entry]


def test_approvals_are_denied_by_default(tmp_path):
    client, log = client_for(tmp_path)
    with client:
        session = client.new_session(str(tmp_path))
        result = client.prompt(session.session_id, "write")
        assert result.events[-1].status == "failed"
    assert permission_answers(log)[0]["result"] == {"outcome": {"outcome": "cancelled"}}


@pytest.mark.parametrize(
    "handler, expected",
    [
        (allow_once_if(lambda request: request.raw_input == {"file_path": "notes.txt"}), {"outcome": "selected", "optionId": "allow_once"}),
        (allow_once_if(lambda request: False), {"outcome": "cancelled"}),
        (lambda request: ApprovalDecision.select("allow_project"), {"outcome": "selected", "optionId": "allow_project"}),
        (lambda request: ApprovalDecision.select("not-offered"), {"outcome": "cancelled"}),
        (lambda request: "yes", {"outcome": "cancelled"}),
        (lambda request: 1 / 0, {"outcome": "cancelled"}),
    ],
)
def test_the_handler_decides_and_anything_invalid_is_a_deny(tmp_path, handler, expected):
    requests = []

    def recording(request):
        requests.append(request)
        return handler(request)

    client, log = client_for(tmp_path, approval_handler=recording)
    with client:
        session = client.new_session(str(tmp_path))
        client.prompt(session.session_id, "write")
    assert permission_answers(log)[0]["result"]["outcome"] == expected
    request = requests[0]
    assert request.session_id == "s1"
    assert request.tool_kind == "edit"
    assert [option.kind for option in request.options] == ["allow_once", "allow_always", "reject_once"]


def test_a_withdrawn_request_gets_no_late_answer(tmp_path):
    import time

    def slow(request):
        time.sleep(0.8)
        return ApprovalDecision.select("allow_once")

    client, log = client_for(tmp_path, approval_handler=slow)
    with client:
        session = client.new_session(str(tmp_path))
        assert client.prompt(session.session_id, "withdraw").stop_reason == "cancelled"
    assert [entry["withdrawn_answered"] for entry in entries(log) if "withdrawn_answered" in entry] == [False]


def test_the_client_offers_no_file_system_to_the_agent(tmp_path):
    client, log = client_for(tmp_path)
    with client:
        session = client.new_session(str(tmp_path))
        client.prompt(session.session_id, "fs")
    answer = [entry["fs_answer"] for entry in entries(log) if "fs_answer" in entry][0]
    assert answer["error"]["code"] == -32601


def test_rpc_errors_and_protocol_versions(tmp_path):
    client, _ = client_for(tmp_path)
    with client:
        session = client.new_session(str(tmp_path))
        with pytest.raises(OrvletRpcError) as error:
            client.prompt(session.session_id, "no such script")
        assert error.value.code == -32603
    other, _ = client_for(tmp_path, extra_env={"FAKE_AGENT_PROTOCOL": "2"})
    with pytest.raises(ProtocolError):
        other.start()
