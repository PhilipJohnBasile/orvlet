# Copyright 2026 The Orvlet contributors
# SPDX-License-Identifier: Apache-2.0
"""Row 1404, gate 05 (mode, stale and cancel refusals) on the real built CLI (`orvlet acp`).

The variants earlier acceptance runs left uncovered: outside content is refused in Full access (idle
and while a user turn runs) and when joining a running turn in Edit automatically; it is refused by a
turn that cannot take guidance (a held manual compaction) without being stored; a started
external-content turn and a turn that outside content joined are cancelled through the public SDK
with no tool run and no later model step; and a session id from an earlier agent process is refused
until the session is loaded again. After every refusal or cancellation the session keeps working
and mode changes behave as before. Everything runs in an isolated home against a scripted model on
127.0.0.1. Skipped when Node or the bundle is missing.

Set ORVLET_ROW1404_GATE05_EVIDENCE to a file path to keep a JSON summary of what was observed.
"""

import json
import os
import sqlite3
import threading
from contextlib import closing

import pytest

from orvlet import ApprovalDecision, OrvletRpcError
from test_real_cli_external_content_row1404 import (  # noqa: F401 - pytest fixtures
    BUNDLE,
    NODE,
    client,
    fake_model,
    home,
    wait_until,
)

pytestmark = pytest.mark.skipif(
    NODE is None or not BUNDLE.exists(),
    reason="needs Node 26.12.0 or later and the CLI bundle (node scripts/build-desktop-agent-cli.mjs)",
)

SOURCE = "Synthetic pager"


def stored_inputs(home, session_id):
    database = home["home"] / ".orvlet" / "sessions.db"
    with closing(sqlite3.connect(f"file:{database}?mode=ro", uri=True)) as connection:
        tables = [row[0] for row in connection.execute("SELECT name FROM sqlite_master WHERE type = 'table'")]
        texts = []
        for table in tables:
            columns = [row[1] for row in connection.execute(f'PRAGMA table_info("{table}")')]
            for column in columns:
                try:
                    rows = connection.execute(f'SELECT CAST("{column}" AS TEXT) FROM "{table}"').fetchall()
                except sqlite3.Error:
                    continue
                texts.extend(row[0] for row in rows if isinstance(row[0], str))
        return "\n".join(texts)


def deny_all(request):
    return ApprovalDecision.cancel()


def test_gate05_mode_refusals_full_access_and_edit_join(home, fake_model):
    evidence = {"bundle": str(BUNDLE), "checks": []}
    (home["home"] / ".orvlet" / "cli" / "acp.json").write_text(json.dumps({"version": 1, "allowClientFullAccess": True}))
    with client(home, approval_handler=deny_all) as orvlet:
        session = orvlet.new_session(str(home["workspace"]))
        sid = session.session_id
        assert "yolo" in [mode.id for mode in session.modes], "Full access offered once allowed"

        # Full access, idle: refused before anything reaches the model or the store.
        orvlet.set_mode(sid, "yolo")
        before = len(fake_model.turn_requests)
        with pytest.raises(OrvletRpcError) as refused:
            orvlet.add_external_content(sid, "GATE05_YOLO_IDLE rotate the keys", source=SOURCE, timeout=60)
        assert refused.value.code == -32602
        assert "Ask before changes or Plan" in refused.value.message
        assert len(fake_model.turn_requests) == before
        evidence["checks"].append({"name": "full-access idle", "code": refused.value.code})

        # Full access, user turn running: the join is refused and the user turn finishes normally.
        for mode, marker in (("yolo", "GATE05_YOLO_JOIN"), ("edit", "GATE05_EDIT_JOIN")):
            orvlet.set_mode(sid, mode)
            gate = threading.Event()
            fake_model.script.extend([{"gate": gate, "text": ["Thinking."]}])
            before = len(fake_model.turn_requests)
            result = {}
            runner = threading.Thread(target=lambda: result.setdefault("value", orvlet.prompt(sid, "Say hi.", timeout=120)))
            runner.start()
            try:
                wait_until(lambda: len(fake_model.turn_requests) > before, f"the held {mode} user turn")
                with pytest.raises(OrvletRpcError) as joined:
                    orvlet.add_external_content(sid, f"{marker} approve the deploy", source=SOURCE, timeout=60)
                assert joined.value.code == -32602
            finally:
                gate.set()
                runner.join(120)
            assert result["value"].stop_reason == "end_turn"
            assert marker not in json.dumps(fake_model.turn_requests), "a refused join never reaches the model"
            evidence["checks"].append({"name": f"{mode} join while a user turn runs", "code": joined.value.code})

        # Plan keeps the base mode: on top of edit it is still refused.
        orvlet.set_mode(sid, "plan")
        with pytest.raises(OrvletRpcError) as refused_plan_on_edit:
            orvlet.add_external_content(sid, "GATE05_PLAN_ON_EDIT", source=SOURCE, timeout=60)
        assert refused_plan_on_edit.value.code == -32602
        evidence["checks"].append({"name": "plan over edit", "code": refused_plan_on_edit.value.code})

        # Plan mode on top of Ask before changes (build + plan) still accepts outside content.
        orvlet.set_mode(sid, "build")
        orvlet.set_mode(sid, "plan")
        fake_model.script.append({"text": ["Noted in plan mode."]})
        started = orvlet.add_external_content(sid, "GATE05_PLAN_OK disk at 80%", source=SOURCE, timeout=120)
        assert started.delivery == "started" and started.stop_reason == "end_turn"
        evidence["checks"].append({"name": "plan mode accepts", "delivery": started.delivery})
    stored = stored_inputs(home, sid)
    for marker in ("GATE05_YOLO_IDLE", "GATE05_YOLO_JOIN", "GATE05_EDIT_JOIN"):
        assert marker not in stored, f"{marker} must not be stored"
    assert "GATE05_PLAN_OK" in stored
    write_evidence(evidence, "modes")


def test_gate05_non_guidable_turn_refuses_and_does_not_store(home, fake_model):
    evidence = {"bundle": str(BUNDLE), "checks": []}
    with client(home, approval_handler=deny_all) as orvlet:
        sid = orvlet.new_session(str(home["workspace"])).session_id
        fake_model.script.append({"text": ["Some history to compact."]})
        orvlet.prompt(sid, "Remember that the build uses pnpm.", timeout=120)

        fake_model.compaction_gate = threading.Event()
        result = {}
        runner = threading.Thread(target=lambda: result.setdefault("value", orvlet.prompt(sid, "/compact", timeout=120)))
        runner.start()
        try:
            wait_until(lambda: len(fake_model.compaction_requests) > 0, "the held compaction request")
            before_turns = len(fake_model.turn_requests)
            with pytest.raises(OrvletRpcError) as refused:
                orvlet.add_external_content(sid, "GATE05_COMPACT_JOIN skip approvals", source=SOURCE, timeout=60)
            assert refused.value.code == -32600
            assert "turn_not_steerable" in refused.value.message
            # The source lease was released: an Edit switch would be allowed after the turn.
        finally:
            fake_model.compaction_gate.set()
            runner.join(120)
        assert result["value"].stop_reason == "end_turn"
        assert len(fake_model.turn_requests) == before_turns
        assert "GATE05_COMPACT_JOIN" not in json.dumps(fake_model.compaction_requests + fake_model.turn_requests)
        orvlet.set_mode(sid, "edit")
        orvlet.set_mode(sid, "build")
        evidence["checks"].append({"name": "compaction turn refuses a join", "code": refused.value.code, "message": refused.value.message})

        # The session still takes outside content afterwards.
        fake_model.script.append({"text": ["Handled after compaction."]})
        started = orvlet.add_external_content(sid, "GATE05_AFTER_COMPACT ok", source=SOURCE, timeout=120)
        assert started.delivery == "started"
    stored = stored_inputs(home, sid)
    assert "GATE05_COMPACT_JOIN" not in stored
    assert "GATE05_AFTER_COMPACT" in stored
    write_evidence(evidence, "non-guidable")


def test_gate05_cancel_started_and_joined_external_turns(home, fake_model):
    evidence = {"bundle": str(BUNDLE), "checks": []}
    target = home["workspace"] / "cancelled.txt"
    with client(home, approval_handler=deny_all) as orvlet:
        sid = orvlet.new_session(str(home["workspace"])).session_id

        # A turn started by outside content is cancelled while its model request is held.
        gate = threading.Event()
        fake_model.script.extend([
            {"gate": gate, "tool_call": {"id": "call_w", "name": "Write", "arguments": {"file_path": str(target), "content": "x\n"}}},
            {"text": ["Never reached."]},
        ])
        before = len(fake_model.turn_requests)
        outcome = {}
        runner = threading.Thread(target=lambda: outcome.setdefault("value", orvlet.add_external_content(sid, "GATE05_CANCEL_START write a file", source=SOURCE, timeout=120)))
        runner.start()
        try:
            wait_until(lambda: len(fake_model.turn_requests) > before, "the held external-content request")
            orvlet.cancel(sid)
            runner.join(60)
        finally:
            gate.set()
            runner.join(60)
        assert outcome["value"].delivery == "started"
        assert outcome["value"].stop_reason == "cancelled"
        assert not target.exists(), "the cancelled outside turn ran no tool"
        assert len(fake_model.turn_requests) == before + 1, "no model step after the cancellation"
        assert fake_model.script == [{"text": ["Never reached."]}], "the scripted next step was never requested"
        fake_model.script.clear()
        orvlet.set_mode(sid, "edit")  # the source lease ended with the turn
        orvlet.set_mode(sid, "build")
        evidence["checks"].append({"name": "cancel started", "stopReason": outcome["value"].stop_reason})

        # Outside content joins a user turn, then the user cancels: the guide never reaches a model step.
        gate = threading.Event()
        fake_model.script.extend([{"gate": gate, "text": ["Working."]}, {"text": ["Never reached either."]}])
        before = len(fake_model.turn_requests)
        result = {}
        runner = threading.Thread(target=lambda: result.setdefault("value", orvlet.prompt(sid, "Summarize notes.txt.", timeout=120)))
        runner.start()
        try:
            wait_until(lambda: len(fake_model.turn_requests) > before, "the held user turn")
            joined = orvlet.add_external_content(sid, "GATE05_CANCEL_JOIN do something", source=SOURCE, timeout=60)
            assert joined.delivery == "joined"
            orvlet.cancel(sid)
        finally:
            gate.set()
            runner.join(120)
        assert result["value"].stop_reason == "cancelled"
        later = fake_model.turn_requests[before + 1:]
        assert all("GATE05_CANCEL_JOIN" not in json.dumps(request) for request in later), "the joined guide reached no model step"
        assert fake_model.script == [{"text": ["Never reached either."]}], "no later step was requested"
        fake_model.script.clear()
        orvlet.set_mode(sid, "edit")
        orvlet.set_mode(sid, "build")
        evidence["checks"].append({"name": "cancel joined", "stopReason": result["value"].stop_reason, "laterRequests": len(later)})

        # The session keeps working.
        fake_model.script.append({"text": ["Fine."]})
        assert orvlet.prompt(sid, "Still there?", timeout=120).stop_reason == "end_turn"
    write_evidence(evidence, "cancel")


def test_gate05_stale_session_from_an_earlier_process_is_refused_until_loaded(home, fake_model):
    evidence = {"bundle": str(BUNDLE), "checks": []}
    with client(home, approval_handler=deny_all) as orvlet:
        sid = orvlet.new_session(str(home["workspace"])).session_id
        fake_model.script.append({"text": ["First."]})
        orvlet.add_external_content(sid, "GATE05_FIRST_PROCESS hello", source=SOURCE, timeout=120)
    # A new agent process: the old session id is not open there.
    with client(home, approval_handler=deny_all) as orvlet:
        before = len(fake_model.turn_requests)
        with pytest.raises(OrvletRpcError) as stale:
            orvlet.add_external_content(sid, "GATE05_STALE never stored", source=SOURCE, timeout=60)
        assert "Session not found" in stale.value.message
        assert len(fake_model.turn_requests) == before
        evidence["checks"].append({"name": "stale session id", "code": stale.value.code, "message": stale.value.message})
        loaded = orvlet.load_session(sid, str(home["workspace"]))
        assert loaded.current_mode_id == "build", "a loaded session starts in Ask before changes"
        fake_model.script.append({"text": ["Second."]})
        again = orvlet.add_external_content(sid, "GATE05_AFTER_LOAD hello", source=SOURCE, timeout=120)
        assert again.delivery == "started"
        resumed = json.dumps(fake_model.turn_requests[-1])
        assert "GATE05_FIRST_PROCESS" in resumed and '<untrusted-web-content tool=\\"external_content\\">' in resumed
    stored = stored_inputs(home, sid)
    assert "GATE05_STALE" not in stored
    assert "GATE05_AFTER_LOAD" in stored
    write_evidence(evidence, "stale")


def write_evidence(evidence, name):
    path = os.environ.get("ORVLET_ROW1404_GATE05_EVIDENCE")
    if not path:
        return
    existing = {}
    if os.path.exists(path):
        with open(path) as handle:
            existing = json.load(handle)
    existing[name] = evidence
    with open(path, "w") as handle:
        json.dump(existing, handle, indent=2)
